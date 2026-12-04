/**
 * sync.js — 하이브리드 동기화 계층.
 *
 *   1) P2P 우선: PeerJS(WebRTC) 로 호스트 ↔ 참가자 직접 연결 (peerId = turnsync-<roomId>)
 *   2) 폴백: Worker URL 이 있거나 P2P 가 3.5초 안에 붙지 않으면 Cloudflare Worker 릴레이(HTTP 폴링)
 *   3) 둘 다 없으면 호스트는 로컬 모드
 *
 * 시계: 상태의 endsAt 은 "호스트 시계" 기준이다. 참가자는 ping/pong 또는 릴레이 응답의
 * hostNow 로 오프셋을 구해 hostNow() 를 만들고, 그 값으로 남은 시간을 계산한다.
 */

import { normalizeState } from './core.js';

export const STATUS = {
  CONNECTING: 'connecting',
  P2P: 'p2p',
  P2P_WAITING: 'p2p-waiting',
  RELAY: 'relay',
  LOCAL: 'local',
  OFFLINE: 'offline',
};

export const STATUS_LABEL = {
  [STATUS.CONNECTING]: '연결 중…',
  [STATUS.P2P]: 'P2P 연결됨',
  [STATUS.P2P_WAITING]: 'P2P 대기 중',
  [STATUS.RELAY]: '릴레이 연결됨',
  [STATUS.LOCAL]: '로컬 모드',
  [STATUS.OFFLINE]: '연결 안 됨',
};

const DEFAULT_P2P_TIMEOUT = 3500;
const DEFAULT_POLL_MS = 1200;
const PING_INTERVAL = 10000;

export function normalizeWorkerUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let value = trimmed;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    if (!/^https?:\/\//i.test(value)) return '';
  } else {
    value = `https://${value}`;
  }
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol)) return '';
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '';
  }
}

/** ?peer=127.0.0.1:9000&peerpath=/peerjs&peersecure=1 → PeerJS 옵션 */
export function peerConfigFrom(value) {
  if (!value) return null;
  try {
    const raw = value.includes('://') ? value : `https://${value}`;
    const url = new URL(raw);
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    return {
      host: url.hostname,
      port,
      path: url.pathname && url.pathname !== '/' ? url.pathname.replace(/\/+$/, '') : '/',
      secure: url.protocol === 'https:',
    };
  } catch {
    return null;
  }
}

function normalizeStatusDetail(detail) {
  return {
    peers: 0,
    relayWaiting: false,
    ...detail,
  };
}

export class RoomSync {
  constructor(options = {}) {
    this.roomId = String(options.roomId || '').toUpperCase();
    this.role = options.role === 'host' ? 'host' : 'participant';
    this.hostKey = options.hostKey || '';
    this.workerUrl = normalizeWorkerUrl(options.workerUrl || '');
    this.enableP2P = options.enableP2P !== false;
    this.peerConfig = options.peerConfig || null;
    this.peerFactory = options.peerFactory || ((id, opts) => {
      if (typeof Peer === 'undefined') throw new Error('PeerJS not loaded');
      return new Peer(id, opts);
    });
    this.now = options.now || (() => Date.now());
    this.fetchImpl = options.fetchImpl || ((...args) => fetch(...args));
    this.onState = options.onState || (() => {});
    this.onStatus = options.onStatus || (() => {});
    this.p2pTimeoutMs = options.p2pTimeoutMs || DEFAULT_P2P_TIMEOUT;
    this.pollMs = options.pollMs || DEFAULT_POLL_MS;
    this.failRetryMs = options.failRetryMs || 3000;

    this.state = null;
    this.status = STATUS.CONNECTING;
    this.statusDetail = normalizeStatusDetail({});
    this.peer = null;
    this.peerReady = false;
    this.connections = new Map();
    this.clockOffset = 0;
    this.clockRtt = 0;
    this.hasClock = false;
    this.lastRevision = 0;
    this.stopped = false;
    this.timers = new Set();
    this.pollTimer = null;
    this.pollFailures = 0;
    this.relayOnline = false;
    this.postInFlight = false;
    this.postQueued = false;
  }

  setStatus(status, detail = {}) {
    this.status = status;
    this.statusDetail = normalizeStatusDetail({ peers: this.connections.size, ...detail });
    this.onStatus({
      status,
      label: STATUS_LABEL[status] || status,
      mode: status === STATUS.P2P || status === STATUS.P2P_WAITING ? 'p2p' : status,
      peers: this.statusDetail.peers,
      relayWaiting: this.statusDetail.relayWaiting,
      workerUrl: this.workerUrl,
    });
  }

  hostNow() {
    return this.now() + (this.hasClock ? this.clockOffset : 0);
  }

  later(fn, ms) {
    const id = setTimeout(() => {
      this.timers.delete(id);
      if (!this.stopped) fn();
    }, ms);
    this.timers.add(id);
    return id;
  }

  clearTimers() {
    for (const id of this.timers) clearTimeout(id);
    this.timers.clear();
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  // ── 시작 ──────────────────────────────────────────────────────────────
  start(initialState = null) {
    this.stopped = false;
    if (initialState) this.state = initialState;
    if (!this.roomId) {
      this.setStatus(STATUS.LOCAL);
      return;
    }
    if (this.role === 'host') this.startHost();
    else this.startParticipant();
  }

  startHost() {
    this.setStatus(this.enableP2P || this.workerUrl ? STATUS.CONNECTING : STATUS.LOCAL);
    if (this.enableP2P) this.openHostPeer();
    if (this.workerUrl) {
      this.mirrorToRelay();
      this.later(() => this.heartbeat(), 5000);
    } else if (!this.enableP2P) {
      this.setStatus(STATUS.LOCAL);
    }
  }

  openHostPeer() {
    let peer;
    try {
      peer = this.peerFactory(`turnsync-${this.roomId}`, this.peerConfig || {});
    } catch (error) {
      this.hostPeerFailed(error);
      return;
    }
    this.peer = peer;
    let opened = false;
    const openTimer = this.later(() => {
      if (!opened) this.hostPeerFailed(new Error('peer timeout'));
    }, this.p2pTimeoutMs * 2);

    peer.on('open', () => {
      opened = true;
      clearTimeout(openTimer);
      this.peerReady = true;
      this.setStatus(this.connections.size ? STATUS.P2P : STATUS.P2P_WAITING);
    });
    peer.on('connection', (conn) => this.attachHostConnection(conn));
    peer.on('error', (error) => {
      // 이미 열린 뒤의 일시적 오류는 연결별로 처리하고, 치명적이면 릴레이로 넘긴다.
      if (!opened || ['network', 'server-error', 'socket-error', 'unavailable-id'].includes(error?.type)) {
        this.hostPeerFailed(error);
      }
    });
    peer.on('disconnected', () => {
      if (this.stopped) return;
      this.later(() => {
        try { peer.reconnect(); } catch { /* noop */ }
      }, 1500);
    });
  }

  hostPeerFailed(error) {
    this.peerReady = false;
    if (this.peer) {
      try { this.peer.destroy(); } catch { /* noop */ }
      this.peer = null;
    }
    this.connections.clear();
    this.setStatus(this.workerUrl ? STATUS.RELAY : STATUS.LOCAL, { error: error?.type || 'p2p_failed' });
  }

  attachHostConnection(conn) {
    const id = conn.peer || `c${Math.random().toString(36).slice(2, 8)}`;
    conn.on('open', () => {
      this.connections.set(id, conn);
      this.sendState(conn);
      this.setStatus(this.peerReady ? STATUS.P2P : STATUS.RELAY);
    });
    conn.on('data', (data) => this.handleHostData(conn, data));
    conn.on('close', () => {
      this.connections.delete(id);
      this.setStatus(this.connections.size ? STATUS.P2P : this.peerReady ? STATUS.P2P_WAITING : this.workerUrl ? STATUS.RELAY : STATUS.LOCAL);
    });
    conn.on('error', () => {
      this.connections.delete(id);
    });
    // 이미 열린 연결로 전달되는 경우도 있다.
    if (conn.open) {
      this.connections.set(id, conn);
      this.sendState(conn);
      this.setStatus(STATUS.P2P);
    }
  }

  handleHostData(conn, data) {
    if (!data || typeof data !== 'object') return;
    if (data.t === 'ping') {
      this.safeSend(conn, { t: 'pong', t0: data.t0, t1: this.now() });
      return;
    }
    if (data.t === 'hello' || data.t === 'state?') {
      this.sendState(conn);
    }
  }

  sendState(conn) {
    if (!this.state) return;
    this.safeSend(conn, { t: 'state', state: this.state, hostNow: this.now() });
  }

  safeSend(conn, payload) {
    try {
      if (conn && conn.open !== false) conn.send(payload);
    } catch {
      /* 연결이 닫히는 중이면 무시 */
    }
  }

  broadcast() {
    if (!this.state) return;
    for (const conn of this.connections.values()) this.sendState(conn);
  }

  heartbeat() {
    if (this.stopped) return;
    if (this.workerUrl) this.mirrorToRelay();
    this.later(() => this.heartbeat(), 5000);
  }

  // ── 호스트 → 릴레이 미러 ───────────────────────────────────────────────
  async mirrorToRelay() {
    if (!this.workerUrl || !this.state || this.stopped) return;
    if (this.postInFlight) {
      this.postQueued = true;
      return;
    }
    this.postInFlight = true;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const abortTimer = controller ? this.later(() => controller.abort(), 8000) : null;
    try {
      const res = await this.fetchImpl(`${this.workerUrl}/room/${this.roomId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: this.state, hostKey: this.hostKey, hostNow: this.now() }),
        signal: controller?.signal,
        cache: 'no-store',
      });
      this.relayOnline = res.ok || res.status === 409;
      if (this.relayOnline) this.relayFailures = 0;
      if (res.status === 403) this.relayOnline = false;
      if (this.role === 'host' && !this.peerReady) {
        this.setStatus(this.relayOnline ? STATUS.RELAY : this.enableP2P ? STATUS.CONNECTING : STATUS.LOCAL);
      }
    } catch {
      this.relayOnline = false;
      this.relayFailures = (this.relayFailures || 0) + 1;
      if (this.role === 'host' && !this.peerReady) {
        const status = this.relayFailures >= 2 ? STATUS.OFFLINE : STATUS.CONNECTING;
        this.setStatus(status, { error: 'relay_unreachable' });
      }
    } finally {
      if (abortTimer) clearTimeout(abortTimer);
      this.postInFlight = false;
      if (this.postQueued) {
        this.postQueued = false;
        this.mirrorToRelay();
      }
    }
  }

  publish(state) {
    this.state = state;
    this.broadcast();
    if (this.workerUrl) this.mirrorToRelay();
  }

  // ── 참가자 ────────────────────────────────────────────────────────────
  async startParticipant() {
    this.setStatus(STATUS.CONNECTING);
    if (this.enableP2P) {
      const connected = await this.tryP2P();
      if (connected || this.stopped) return;
    }
    if (this.workerUrl) this.startPolling();
    else this.setStatus(STATUS.OFFLINE, { error: 'no_transport' });
  }

  tryP2P() {
    return new Promise((resolve) => {
      let settled = false;
      let peer;
      let conn;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!ok) {
          try { conn?.close(); } catch { /* noop */ }
          try { peer?.destroy(); } catch { /* noop */ }
          if (this.peer === peer) this.peer = null;
        }
        resolve(ok);
      };
      const timer = this.later(() => finish(false), this.p2pTimeoutMs);
      try {
        peer = this.peerFactory(undefined, this.peerConfig || {});
      } catch {
        this.later(() => finish(false), 0);
        return;
      }
      this.peer = peer;
      peer.on('error', (error) => {
        if (['peer-unavailable', 'network', 'server-error', 'socket-error', 'unavailable-id'].includes(error?.type)) {
          finish(false);
        }
      });
      peer.on('open', () => {
        if (settled) return;
        try {
          conn = peer.connect(`turnsync-${this.roomId}`, { reliable: true, serialization: 'json' });
        } catch {
          finish(false);
          return;
        }
        conn.on('open', () => {
          if (settled) {
            try { conn.close(); } catch { /* noop */ }
            return;
          }
          finish(true);
          this.attachParticipantConnection(conn);
        });
        conn.on('error', () => finish(false));
        conn.on('close', () => this.handleParticipantDisconnect());
      });
      peer.on('disconnected', () => {
        if (!this.stopped) this.handleParticipantDisconnect();
      });
    });
  }

  attachParticipantConnection(conn) {
    this.connections.clear();
    this.connections.set('host', conn);
    this.setStatus(STATUS.P2P);
    this.safeSend(conn, { t: 'hello', at: this.now() });
    this.measureClock();
    this.safeSend(conn, { t: 'state?' });
    const reping = () => {
      if (this.stopped || !conn.open) return;
      this.measureClock();
      this.later(reping, PING_INTERVAL);
    };
    this.later(reping, PING_INTERVAL);
    conn.on('data', (data) => this.handleParticipantData(data));
  }

  handleParticipantData(data) {
    if (!data || typeof data !== 'object') return;
    if (data.t === 'pong') {
      this.addClockSample(data.t0, data.t1);
      return;
    }
    if (data.t === 'state') {
      if (Number.isFinite(data.hostNow)) {
        const rtt = this.clockRtt || 60;
        this.addClockOffset(data.hostNow + rtt / 2 - this.now());
      }
      this.applyState(data.state);
    }
  }

  measureClock() {
    const conn = this.connections.get('host');
    if (!conn) return;
    for (let i = 0; i < 3; i += 1) {
      this.later(() => this.safeSend(conn, { t: 'ping', t0: this.now() }), i * 120);
    }
  }

  addClockSample(t0, t1) {
    if (!Number.isFinite(t0) || !Number.isFinite(t1)) return;
    const rtt = Math.max(0, this.now() - t0);
    const offset = t1 + rtt / 2 - this.now();
    this.clockRtt = this.clockRtt ? Math.min(this.clockRtt, rtt) : rtt;
    this.addClockOffset(offset);
  }

  addClockOffset(offset) {
    if (!Number.isFinite(offset) || Math.abs(offset) > 24 * 3600 * 1000) return;
    if (!this.hasClock) {
      this.clockOffset = offset;
      this.hasClock = true;
      return;
    }
    // 급격한 튐을 줄이되, 큰 차이(기기 절전 복귀 등)는 빠르게 따라간다.
    const diff = offset - this.clockOffset;
    const factor = Math.abs(diff) > 2000 ? 0.8 : 0.25;
    this.clockOffset += diff * factor;
  }

  applyState(raw) {
    const state = normalizeState(raw);
    if (!state) return;
    if (state.roomId !== this.roomId) return;
    if (state.revision < this.lastRevision) return;
    if (this.state && state.revision === this.lastRevision) {
      this.state = state; // 같은 상태: 다시 그리지 않는다(폴링 깜빡임 방지)
      return;
    }
    this.lastRevision = state.revision;
    this.state = state;
    this.onState(state, { receivedAt: this.now(), hostNow: this.hostNow() });
  }

  handleParticipantDisconnect() {
    if (this.stopped) return;
    const wasP2P = this.status === STATUS.P2P || this.status === STATUS.CONNECTING;
    this.connections.clear();
    if (this.workerUrl) {
      this.startPolling();
      return;
    }
    if (wasP2P) {
      this.setStatus(STATUS.OFFLINE, { error: 'p2p_closed' });
      let attempts = 0;
      const retry = async () => {
        if (this.stopped || attempts >= 5) return;
        attempts += 1;
        this.setStatus(STATUS.CONNECTING);
        const ok = await this.tryP2P();
        if (!ok) this.later(retry, 2500 * attempts);
      };
      this.later(retry, 1500);
    }
  }

  // ── 참가자 → 릴레이 폴링 ───────────────────────────────────────────────
  startPolling() {
    if (!this.workerUrl) return;
    this.pollFailures = 0;
    this.setStatus(STATUS.RELAY, { relayWaiting: !this.state });
    const tick = async () => {
      if (this.stopped) return;
      const started = this.now();
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const abortTimer = controller ? this.later(() => controller.abort(), 6000) : null;
      try {
        const res = await this.fetchImpl(`${this.workerUrl}/room/${this.roomId}`, {
          cache: 'no-store',
          signal: controller?.signal,
        });
        const finished = this.now();
        if (res.status === 404) {
          this.pollFailures = 0;
          this.setStatus(STATUS.RELAY, { relayWaiting: true });
        } else if (!res.ok) {
          throw new Error(`relay ${res.status}`);
        } else {
          const data = await res.json();
          if (data?.ok) {
            this.pollFailures = 0;
            if (Number.isFinite(data.hostNow)) {
              const rtt = Math.max(0, finished - started);
              this.addClockOffset(data.hostNow + rtt / 2 - finished);
            }
            this.applyState(data.state);
            this.setStatus(STATUS.RELAY, { relayWaiting: false });
          }
        }
      } catch {
        this.pollFailures += 1;
        if (this.pollFailures >= 3) this.setStatus(STATUS.OFFLINE, { error: 'relay_unreachable' });
      } finally {
        if (abortTimer) clearTimeout(abortTimer);
        if (!this.stopped) {
          this.pollTimer = setTimeout(tick, this.pollFailures ? this.failRetryMs : this.pollMs);
        }
      }
    };
    tick();
  }

  async retry() {
    this.clearTimers();
    this.stopped = false;
    if (this.role === 'participant') {
      this.lastRevision = 0;
      this.hasClock = false;
      await this.startParticipant();
    } else {
      this.startHost();
    }
  }

  stop() {
    this.stopped = true;
    this.clearTimers();
    for (const conn of this.connections.values()) {
      try { conn.close(); } catch { /* noop */ }
    }
    this.connections.clear();
    try { this.peer?.destroy(); } catch { /* noop */ }
    this.peer = null;
  }
}

export function createSync(options) {
  return new RoomSync(options);
}
