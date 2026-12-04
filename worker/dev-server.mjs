/**
 * 로컬 개발/테스트용 릴레이 서버.
 * Cloudflare Worker 와 같은 API 를 Node 만으로 흉내 낸다 (메모리 저장, 재시작 시 초기화).
 *
 *   node worker/dev-server.mjs 8787
 *   → http://127.0.0.1:8787/health
 */
import http from 'node:http';

const PORT = Number(process.argv[2] || process.env.PORT || 8787);
const rooms = new Map();

export function createRelayServer({ port = PORT } = {}) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = (status, data) => {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(data));
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      res.end();
      return;
    }
    if (url.pathname === '/' || url.pathname === '/health') {
      send(200, { ok: true, service: 'turnsync-relay-dev', now: Date.now(), rooms: rooms.size });
      return;
    }
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] !== 'room' || parts.length !== 2) {
      send(404, { ok: false, error: 'not_found' });
      return;
    }
    const roomId = parts[1].toUpperCase();
    let body = null;
    if (req.method === 'POST' || req.method === 'DELETE') {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 64 * 1024) { send(413, { ok: false, error: 'too_large' }); return; }
        chunks.push(chunk);
      }
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
      } catch {
        send(400, { ok: false, error: 'bad_json' });
        return;
      }
    }
    const now = Date.now();
    if (req.method === 'GET') {
      const record = rooms.get(roomId);
      if (!record) return send(404, { ok: false, error: 'not_found' });
      send(200, {
        ok: true,
        state: record.state,
        revision: record.revision,
        hostNow: record.hostNow + (now - record.receivedAt),
        serverTime: now,
        updatedAt: record.receivedAt,
        stale: now - record.receivedAt > 120000,
      });
      return;
    }
    if (req.method === 'POST') {
      if (!body?.state?.roomId || !/^[0-9A-Z]{4,12}$/.test(roomId) || body.state.roomId !== roomId) {
        return send(400, { ok: false, error: 'bad_state' });
      }
      const key = String(body.hostKey || '');
      if (key.length < 8) return send(400, { ok: false, error: 'bad_hostkey' });
      const record = rooms.get(roomId);
      if (record && record.hostKey !== key) return send(403, { ok: false, error: 'forbidden' });
      const revision = Math.max(1, Math.floor(Number(body.state.revision) || 1));
      if (record && revision < record.revision) return send(409, { ok: false, error: 'stale_revision', revision: record.revision });
      rooms.set(roomId, {
        state: body.state,
        hostKey: key,
        hostNow: Number(body.hostNow) || now,
        receivedAt: now,
        revision,
      });
      return send(200, { ok: true, revision, serverTime: now });
    }
    if (req.method === 'DELETE') {
      const record = rooms.get(roomId);
      if (!record) return send(200, { ok: true, deleted: false });
      if (record.hostKey !== String(body?.hostKey || '')) return send(403, { ok: false, error: 'forbidden' });
      rooms.delete(roomId);
      return send(200, { ok: true, deleted: true });
    }
    send(405, { ok: false, error: 'method_not_allowed' });
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const server = await createRelayServer({ port: PORT });
  console.log(`turnSync relay (dev) → http://127.0.0.1:${PORT}`);
  process.on('SIGTERM', () => server.close());
}
