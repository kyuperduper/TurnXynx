/**
 * 로컬 PeerJS 시그널링 서버(선택). 실제 WebRTC P2P 를 자기 망에서 시험할 때 쓴다.
 *   npm install            # devDependencies(peer)
 *   node tests/e2e/peer-server.mjs 9000
 * 그 뒤 앱을 ?peer=127.0.0.1:9000 으로 열면 이 서버를 통해 연결된다.
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
let PeerServer;
try {
  ({ PeerServer } = require('peer'));
} catch {
  console.error('peer 패키지가 없습니다. 먼저 `npm install` 을 실행하세요.');
  process.exit(1);
}
const port = Number(process.argv[2] || 9000);
const server = PeerServer({ port, path: '/peerjs', allow_discovery: true });
server.on('connection', (client) => console.log('peer connected:', client.getId()));
console.log(`PeerJS signaling → http://127.0.0.1:${port}/peerjs`);
