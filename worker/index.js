/**
 * TurnSync 릴레이 — Cloudflare Worker (선택형).
 *
 * P2P(WebRTC)가 막히는 사내망·방화벽에서도 방 상태를 맞춰 주는 초경량 HTTP 저장소.
 *   GET    /health          → 서비스 상태
 *   GET    /room/:id        → 방 상태(공개 읽기)
 *   POST   /room/:id        → 방 상태 저장(hostKey 필요, 최초 POST가 방을 만든다)
 *   DELETE /room/:id        → 방 삭제(hostKey 필요)
 *
 * 저장소는 Durable Object(ROOMS)를 우선 사용하고, 바인딩이 없으면 KV(TURNSYNC_KV),
 * 둘 다 없으면 isolate 메모리를 쓴다(개발용, 재시작 시 사라짐).
 *
 * 호스트 시계 보정: POST 때 함께 보낸 hostNow(호스트 epoch ms)를 저장하고,
 * GET 응답에서 "지금 이 순간의 호스트 시계"를 hostNow 로 돌려준다.
 * 참가자는 hostNow 로 오프셋을 계산해 남은 시간을 정확히 맞춘다.
 */

const MAX_BODY = 64 * 1024;
const ROOM_TTL_SECONDS = 60 * 60 * 24; // 24시간
const ROOM_ID_RE = /^[0-9A-Z]{4,12}$/;

export function corsHeaders(origin = '*') {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

export function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders(),
      ...extra,
    },
  });
}

export function validRoomId(id) {
  return typeof id === 'string' && ROOM_ID_RE.test(id);
}

export async function sha256Hex(text) {
  const data = new TextEncoder().encode(String(text));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function safeEqual(a, b) {
  const x = String(a || '');
  const y = String(b || '');
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

/** 저장 레코드 → 응답. state 는 클라이언트가 검증하지만 여기서는 크기·형태만 본다. */
export function shapeGet(record, now = Date.now()) {
  if (!record) return null;
  const hostNow = Number(record.hostNow) + Math.max(0, now - Number(record.receivedAt));
  return {
    ok: true,
    state: record.state,
    revision: record.revision,
    hostNow,
    serverTime: now,
    updatedAt: record.receivedAt,
    stale: now - Number(record.receivedAt) > 120000,
  };
}

export async function validatePost(body) {
  if (!body || typeof body !== 'object') return { error: 'bad_body' };
  const state = body.state;
  if (!state || typeof state !== 'object' || typeof state.roomId !== 'string') return { error: 'bad_state' };
  if (state.roomId.toUpperCase() !== state.roomId) return { error: 'bad_state' };
  if (!validRoomId(state.roomId)) return { error: 'bad_state' };
  const hostKey = typeof body.hostKey === 'string' ? body.hostKey : '';
  if (hostKey.length < 8 || hostKey.length > 128) return { error: 'bad_hostkey' };
  const hostNow = Number(body.hostNow);
  const revision = Math.max(1, Math.floor(Number(state.revision) || 1));
  return {
    roomId: state.roomId,
    state,
    hostKey,
    hostNow: Number.isFinite(hostNow) ? hostNow : Date.now(),
    revision,
  };
}

/** 공통 저장소 로직: Durable Object / KV / 메모리가 같은 규칙을 쓴다. */
export async function handleRoomRequest({ method, roomId, body, read, write, remove }) {
  if (!validRoomId(roomId)) return json({ ok: false, error: 'bad_room' }, 400);
  const now = Date.now();
  if (method === 'GET') {
    const record = await read(roomId);
    const shaped = shapeGet(record, now);
    if (!shaped) return json({ ok: false, error: 'not_found' }, 404);
    return json(shaped);
  }
  if (method === 'POST') {
    const valid = await validatePost(body);
    if (valid.error) return json({ ok: false, error: valid.error }, 400);
    if (valid.roomId !== roomId) return json({ ok: false, error: 'room_mismatch' }, 400);
    const record = await read(roomId);
    const keyHash = await sha256Hex(valid.hostKey);
    if (record && !safeEqual(record.hostKeyHash, keyHash)) {
      return json({ ok: false, error: 'forbidden' }, 403);
    }
    if (record && valid.revision < Number(record.revision || 0)) {
      return json({ ok: false, error: 'stale_revision', revision: record.revision }, 409);
    }
    const next = {
      state: valid.state,
      hostKeyHash: keyHash,
      hostNow: valid.hostNow,
      receivedAt: now,
      revision: valid.revision,
    };
    await write(roomId, next);
    return json({ ok: true, revision: next.revision, serverTime: now, hostNow: valid.hostNow });
  }
  if (method === 'DELETE') {
    const hostKey = typeof body?.hostKey === 'string' ? body.hostKey : '';
    const record = await read(roomId);
    if (!record) return json({ ok: true, deleted: false });
    const keyHash = await sha256Hex(hostKey);
    if (!safeEqual(record.hostKeyHash, keyHash)) return json({ ok: false, error: 'forbidden' }, 403);
    await remove(roomId);
    return json({ ok: true, deleted: true });
  }
  return json({ ok: false, error: 'method_not_allowed' }, 405);
}

// ── Durable Object ─────────────────────────────────────────────────────────
export class RoomDurableObject {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const parts = url.pathname.split('/').filter(Boolean);
    const roomId = parts[1] || '';
    let body = null;
    if (request.method === 'POST' || request.method === 'DELETE') {
      try {
        const text = await request.text();
        if (text.length > MAX_BODY) return json({ ok: false, error: 'too_large' }, 413);
        body = text ? JSON.parse(text) : null;
      } catch {
        return json({ ok: false, error: 'bad_json' }, 400);
      }
    }
    const store = this.state.storage;
    return handleRoomRequest({
      method: request.method,
      roomId,
      body,
      read: async (id) => {
        const rec = await store.get(`room:${id}`);
        return rec || null;
      },
      write: async (id, record) => {
        await store.put(`room:${id}`, record);
        await store.setAlarm(Date.now() + ROOM_TTL_SECONDS * 1000);
      },
      remove: async (id) => store.delete(`room:${id}`),
    });
  }

  async alarm() {
    const entries = await this.state.storage.list();
    for (const [key, value] of entries) {
      if (!value || !value.receivedAt || Date.now() - value.receivedAt > ROOM_TTL_SECONDS * 1000) {
        await this.state.storage.delete(key);
      }
    }
  }
}

// ── Worker entry ───────────────────────────────────────────────────────────
export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }
    const url = new URL(request.url);
    const parts = url.pathname.split('/').filter(Boolean);

    if (url.pathname === '/' || url.pathname === '/health') {
      return json({ ok: true, service: 'turnsync-relay', now: Date.now(), storage: env.ROOMS ? 'durable-object' : env.TURNSYNC_KV ? 'kv' : 'memory' });
    }
    if (parts[0] !== 'room' || parts.length !== 2) {
      return json({ ok: false, error: 'not_found' }, 404);
    }
    const roomId = parts[1].toUpperCase();

    if (env.ROOMS) {
      const id = env.ROOMS.idFromName(roomId);
      const stub = env.ROOMS.get(id);
      const forwarded = new Request(`https://relay/room/${roomId}`, {
        method: request.method,
        headers: { 'Content-Type': 'application/json' },
        body: ['POST', 'DELETE'].includes(request.method) ? await request.text() : undefined,
      });
      const res = await stub.fetch(forwarded);
      const text = await res.text();
      return new Response(text, {
        status: res.status,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...corsHeaders() },
      });
    }

    if (env.TURNSYNC_KV) {
      let body = null;
      if (['POST', 'DELETE'].includes(request.method)) {
        try {
          const text = await request.text();
          if (text.length > MAX_BODY) return json({ ok: false, error: 'too_large' }, 413);
          body = text ? JSON.parse(text) : null;
        } catch {
          return json({ ok: false, error: 'bad_json' }, 400);
        }
      }
      return handleRoomRequest({
        method: request.method,
        roomId,
        body,
        read: (id) => env.TURNSYNC_KV.get(`room:${id}`, 'json'),
        write: (id, record) => env.TURNSYNC_KV.put(`room:${id}`, JSON.stringify(record), { expirationTtl: ROOM_TTL_SECONDS }),
        remove: (id) => env.TURNSYNC_KV.delete(`room:${id}`),
      });
    }

    // 바인딩이 하나도 없는 개발 모드: isolate 메모리
    let body = null;
    if (['POST', 'DELETE'].includes(request.method)) {
      try {
        body = JSON.parse((await request.text()) || 'null');
      } catch {
        return json({ ok: false, error: 'bad_json' }, 400);
      }
    }
    return handleRoomRequest({
      method: request.method,
      roomId,
      body,
      read: async (id) => MEMORY.get(id) || null,
      write: async (id, record) => { MEMORY.set(id, record); },
      remove: async (id) => { MEMORY.delete(id); },
    });
  },
};

const MEMORY = new Map();
