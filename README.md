# TurnXynx · 발표순서 · 타이머

발표 순서를 정하고, 남은 시간을 **모든 화면에서 같은 순간에** 보여 주는 웹앱입니다.
설치도, 서버도 없이 GitHub Pages 정적 파일만으로 열립니다.

![호스트 화면](screenshots/desktop.png)

| 참가자(모바일) | 화면공유용 발표 화면 |
| --- | --- |
| ![참가자](screenshots/mobile.png) | ![발표 화면](screenshots/stage.png) |

- **호스트**: 방을 만들고 명단·순서·타이머를 조작합니다. 참가자 링크와 QR을 바로 받습니다.
- **참가자**: 받은 링크로 들어오면 현재 발표자·남은 시간·전체 순서를 실시간으로 함께 봅니다.
- **발표 화면**: Zoom 등에서 화면 공유하기 좋은 큰 글씨 화면. 발표자 이름과 타이머만 남깁니다.

---

## 기능

- **명단**: 한 명씩 추가, 여러 명 한 번에(줄바꿈·쉼표·번호·불릿 자동 정리), 삭제, 인라인 이름 수정, 위/아래 이동
- **공정한 순서**: 남은 사람만 다시 섞기(Fisher–Yates). 이미 발표한 사람은 그대로 둡니다.
- **타이머**: 1·3·5·10분 프리셋, 시작/일시정지, +1분, 완료 & 다음, 되돌리기, 다음 발표 자동 시작 옵션
- **초과 표시**: 10초 이하에서 주황, 0초를 넘기면 빨강과 초과 시간이 계속 표시됩니다.
- **참가자 화면**: 같은 발표자·남은 초(±1초 수준)·전체 순서·예상 종료 시각
- **초대**: 참가자 링크 복사, 자체 생성 QR(외부 라이브러리 없음), 방 코드 6자리
- **발표 화면**: 화면공유용 전체 화면 모드(전체 화면 API + 몰입 레이아웃)
- **테마**: 자동/라이트/다크
- **PWA**: 서비스 워커로 앱 셸 캐시(오프라인에서도 열림), 홈 화면 아이콘
- **소리 알림**: 10초 남음, 종료 시 짧은 비프(끄기 가능)
- **화면 켜짐 유지**: 지원 브라우저에서 발표 중 화면 꺼짐 방지

## 동작 방식 (하이브리드 동기화)

GitHub Pages는 정적 파일만 서빙하므로 방 상태를 맞춰 줄 연결을 따로 둡니다.
TurnXynx는 **P2P 우선, 릴레이 폴백**으로 동작합니다.

```
호스트 브라우저 ──(WebRTC/PeerJS, 기본)── 참가자 브라우저
      │                                        ▲
      └──(HTTP POST, 폴백)── Cloudflare Worker ─┘  (참가자는 1.2초 폴링)
```

| 상황 | 상태 배지 | 동작 |
| --- | --- | --- |
| PeerJS로 참가자가 직접 붙음 | `P2P 연결됨` | 호스트가 조작하면 즉시 전송 |
| P2P가 3.5초 안에 붙지 않거나 막힌 망, Worker URL이 설정됨 | `릴레이 연결됨` | Worker에 상태를 올리고 참가자는 폴링 |
| 둘 다 없음(호스트만 사용) | `로컬 모드` | 이 브라우저에서만 동작 |

- PeerJS 피어 ID는 `turnxynx-<방코드>` 로 고정됩니다.
- 방 상태의 `endsAt`은 **호스트 시계** 기준입니다. 참가자는 `ping/pong`(P2P) 또는 Worker가 돌려주는 `hostNow`(릴레이)로 시계 오프셋을 구해 남은 시간을 계산합니다. 기기 시계가 달라도 같은 숫자가 보입니다.
- Worker는 **선택 사항**입니다. 사내망에서 P2P가 막히거나, 호스트가 탭을 닫아도 참가자가 마지막 상태를 계속 보고 싶을 때 배포하세요.

## 빠른 시작 (로컬)

```bash
cd TurnXynx
python3 -m http.server 8080
# 브라우저에서 http://127.0.0.1:8080
```

1. **방 만들기** → 제목·발표 시간 선택 → 명단 입력
2. 상단 **공유** → 참가자 링크/QR 복사
3. 참가자는 링크를 열면 자동으로 같은 화면을 봅니다.

> P2P는 HTTPS(또는 `localhost`)에서 동작합니다. `file://` 로 열면 브라우저 보안 정책 때문에
> WebRTC·클립보드·서비스 워커가 제한됩니다. 반드시 로컬 서버나 GitHub Pages로 여세요.

## GitHub Pages 배포

정적 파일만 있으므로 빌드 단계가 없습니다.

1. GitHub에서 새 저장소를 만듭니다(무료 플랜에서 Pages를 쓰려면 **Public**).
   - 빈 저장소 만들기: <https://github.com/new?name=TurnXynx&description=TurnXynx%20%E2%80%94%20%EB%B0%9C%ED%91%9C%EC%88%9C%EC%84%9C%C2%B7%ED%83%80%EC%9D%B4%EB%A8%B8&visibility=public>
2. 이 폴더를 그대로 올립니다.

   ```bash
   git remote add origin https://github.com/<아이디>/TurnXynx.git
   git push -u origin main
   ```

3. 저장소 → **Settings → Pages** → Source: **Deploy from a branch**, Branch: **main / (root)** → Save
4. 1~2분 뒤 `https://<아이디>.github.io/TurnXynx/` 에서 열립니다.

정적 파일을 크게 바꾼 뒤 방문자에게 즉시 반영하려면 `sw.js` 의 `VERSION` 값을 올려 주세요(서비스 워커 캐시).

`index.html` 이 루트에 있으므로 별도 설정이 필요 없습니다. 하위 경로(`/TurnXynx/`)에서도
모든 자산을 상대 경로로 불러옵니다.

## Cloudflare Worker 배포 (선택)

P2P 폴백용 릴레이입니다. 무료 플랜으로 충분합니다(Durable Objects SQLite 또는 KV).

```bash
cd TurnXynx/worker
npm install -g wrangler        # 또는 npx wrangler
wrangler login

# Durable Object 그대로 배포 (wrangler.toml 기본값)
wrangler deploy
# → https://turnxynx-relay.<계정>.workers.dev
```

- 앱에서 **설정(⚙) → 릴레이 Worker URL** 에 위 주소를 넣고 저장하면, 이후 공유 링크에
  `&worker=...` 가 붙어 참가자도 자동으로 릴레이를 사용합니다.
- 또는 링크에 직접 `?worker=https://turnxynx-relay.<계정>.workers.dev` 를 붙여도 됩니다.

**KV 로만 쓰고 싶다면** `worker/wrangler.toml` 에서 Durable Object 바인딩과 migrations 를 지우고
KV 주석을 풀어 주세요.

```bash
wrangler kv namespace create TURNXYNX_KV   # 출력된 id 를 toml 에 넣기
wrangler deploy
```

### API

| 메서드 | 경로 | 설명 |
| --- | --- | --- |
| `GET` | `/health` | 상태·저장소 종류·서버 시각 |
| `GET` | `/room/:id` | 방 상태(공개 읽기) + `hostNow` |
| `POST` | `/room/:id` | 상태 저장. 최초 POST가 방을 만들고 `hostKey` 로 잠급니다. |
| `DELETE` | `/room/:id` | 방 삭제(`hostKey` 필요) |

- CORS 허용(`*`), 요청 본문 64KB 제한, 방은 24시간 뒤 자동 정리.
- `POST` 본문: `{ "state": {...}, "hostKey": "...", "hostNow": 1700000000000 }`
- `409 stale_revision` 은 더 새로운 상태가 이미 저장되어 있다는 뜻입니다.

## 로컬에서 릴레이/P2P 시험

```bash
# 릴레이(Worker 대역, 메모리 저장) — 앱 설정에 http://127.0.0.1:8787 입력
node worker/dev-server.mjs 8787

# 실제 PeerJS 시그널링 서버 (npm install 필요) — 앱을 ?peer=127.0.0.1:9000 으로 열기
npm install
node tests/e2e/peer-server.mjs 9000
```

## 테스트

```bash
npm test          # node --test — 타이머 상태기계·직렬화·QR·Worker·동기화 43개
python3 tests/e2e/run_e2e.py   # Playwright E2E 67개 (데스크톱 1280×800, 모바일 390×844)
```

E2E는 정적 서버와 로컬 릴레이를 띄우고, 실제 브라우저 두 개로

- 렌더링·테마·공유 모달·QR 디코드·클립보드 복사
- 명단 추가/일괄/삭제/이름수정/이동/섞기
- 타이머 시작·일시정지·+1분·완료·되돌리기
- 발표 화면, 콘솔 오류 0
- **릴레이로 호스트↔참가자 동기화**(발표자·남은 초·순서·완료/시작 전파)
- **P2P 코드 경로** — 이 샌드박스에서는 WebRTC 데이터 채널이 열리지 않아,
  테스트가 `vendor/peerjs.min.js` 를 테스트용 전송 대역으로 바꿔치기해 핸드셰이크·시계 보정·
  상태 방송을 실제 브라우저에서 검증합니다(`tests/e2e/fake-peerjs.js`).

스크린샷은 `screenshots/` 에 저장됩니다.

## URL 파라미터

| 파라미터 | 의미 |
| --- | --- |
| `?room=ABCDEF` | 참가자로 입장 |
| `?room=ABCDEF&host=<hostKey>` | 호스트로 입장(관리자 링크) |
| `?worker=https://...` | 릴레이 Worker 사용 |
| `?peer=호스트:포트` | 자체 PeerJS 시그널링 서버 |
| `?p2p=0` | P2P를 끄고 처음부터 릴레이만 사용 |
| `?nosw=1` | 서비스 워커 등록을 끔(개발용) |

## 보안·개인정보

- 방 상태에는 **발표자 이름과 타이머 정보만** 담깁니다. 계정·이메일·IP를 저장하지 않습니다.
- 방 코드를 아는 사람은 누구나 그 방의 상태를 **읽을 수 있습니다**(참가자 화면의 전제).
- 쓰기(순서·타이머 변경)는 `hostKey` 가 있어야만 가능합니다. 관리자 링크에는 이 키가 들어 있으니
  공유하지 마세요. (앱도 관리자 링크를 참가자에게 숨깁니다.)
- Worker는 방을 24시간 뒤 지웁니다. 같은 방 코드를 재사용하지 않습니다(매번 새로 생성).

## 알려진 제한

- **호스트 탭을 닫으면 P2P 방은 끝납니다.** 참가자가 마지막 상태를 계속 보려면 릴레이를 배포하세요.
- 일부 사내망은 WebRTC(UDP)를 막습니다. 이때는 3.5초 뒤 자동으로 릴레이로 넘어갑니다.
- 발표자별로 다른 시간을 줄 수는 없습니다(전체 프리셋 1/3/5/10분 + 현재 발표자 +1분).
- 이 개발 환경에서는 실제 WebRTC 연결을 검증하지 못했습니다(ICE 단계에서 정지). 실기(아이폰/PC)에서
  P2P 배지가 `P2P 연결됨` 으로 바뀌는지 확인이 필요합니다.

## 구조

```
TurnXynx/
├── index.html          화면 마크업(랜딩 · 호스트/참가자 · 발표 화면 · 모달)
├── styles.css          디자인 시스템(라이트/다크, 반응형)
├── app.js              화면 상태·이벤트·렌더링
├── core.js             순수 타이머/명단/상태 로직 (Node 테스트와 공유)
├── sync.js             하이브리드 동기화(P2P · 릴레이 · 시계 보정)
├── qr.js               의존성 없는 QR 인코더(byte 모드, ECC M)
├── sw.js               서비스 워커(앱 셸 캐시)
├── manifest.webmanifest
├── vendor/peerjs.min.js
├── vendor/fonts/turnxynx-mono.woff2   타이머 숫자 전용 서브셋(JetBrains Mono Bold)
├── worker/index.js     Cloudflare Worker + Durable Object
├── worker/wrangler.toml
├── worker/dev-server.mjs
├── tests/unit/*.test.mjs
└── tests/e2e/run_e2e.py · fake-peerjs.js · peer-server.mjs
```

## 라이선스

- 코드: MIT
- 타이머 숫자 폰트: [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono) Bold 서브셋 — SIL Open Font License 1.1 (`vendor/fonts/OFL.txt`)
- [PeerJS](https://peerjs.com) — MIT
