#!/usr/bin/env python3
"""
TurnSync E2E 검수.

- 정적 서버 + 테스트용 시그널링 엔드포인트(/__sig/*)를 띄운다.
- 실제 Cloudflare Worker 대신 같은 API 의 로컬 릴레이(worker/dev-server.mjs)를 띄운다.
- Chromium 데스크톱(1280×800)·모바일(390×844)에서 렌더링, 명단, 섞기, 타이머, 모달,
  QR/링크 복사, 발표 화면, 릴레이 동기화(두 브라우저), P2P 코드 경로(전송 대역)를 검증한다.
- 콘솔 오류 0을 확인하고 screenshots/*.png 를 남긴다.

실행:  python3 tests/e2e/run_e2e.py
전제:  pip install playwright && playwright install chromium
       (환경에 따라 LD_LIBRARY_PATH 로 chromium 라이브러리를 지정해야 할 수 있다)
"""
from __future__ import annotations

import http.server
import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
from pathlib import Path

from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[2]
SHOTS = ROOT / "screenshots"
PORT = int(os.environ.get("TURNSYNC_E2E_PORT", "8090"))
RELAY_PORT = int(os.environ.get("TURNSYNC_RELAY_PORT", "8790"))
ORIGIN = f"http://127.0.0.1:{PORT}"
RELAY = f"http://127.0.0.1:{RELAY_PORT}"

MESSAGES: list[tuple[int, str, dict]] = []
SEQ = 0
LOCK = threading.Lock()

FAILURES: list[str] = []
CHECKS = 0


def check(cond: bool, msg: str) -> None:
    global CHECKS
    CHECKS += 1
    if cond:
        print(f"  ✓ {msg}")
    else:
        print(f"  ✗ {msg}")
        FAILURES.append(msg)


def section(name: str) -> None:
    print(f"\n▶ {name}")


def clock_to_seconds(text: str) -> int:
    text = text.strip().lstrip("-")
    parts = [int(p) for p in text.split(":")]
    total = 0
    for p in parts:
        total = total * 60 + p
    return total


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def _json(self, status: int, data: dict) -> None:
        body = json.dumps(data).encode()
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass  # 페이지가 이동하며 폴링을 끊는 경우

    def do_POST(self):
        path = urllib.parse.urlparse(self.path).path
        if path != "/__sig/send":
            self._json(404, {"ok": False})
            return
        length = int(self.headers.get("Content-Length") or 0)
        payload = json.loads(self.rfile.read(length) or b"{}")
        global SEQ
        with LOCK:
            SEQ += 1
            MESSAGES.append((SEQ, payload.get("to", ""), payload.get("payload") or {}))
        self.send_response(204)
        self.end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/__sig/poll":
            params = urllib.parse.parse_qs(parsed.query)
            for_id = (params.get("for") or [""])[0]
            since = int((params.get("since") or ["0"])[0])
            with LOCK:
                msgs = [p for (s, to, p) in MESSAGES if to == for_id and s > since]
                nxt = SEQ  # since 는 배타적: 마지막으로 본 전역 seq
            self._json(200, {"messages": msgs, "next": nxt})
            return

        rel = parsed.path.lstrip("/") or "index.html"
        target = (ROOT / rel).resolve()
        if not str(target).startswith(str(ROOT)) or not target.exists() or target.is_dir():
            self._json(404, {"ok": False, "error": "not_found"})
            return
        types = {
            ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
            ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
            ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml",
            ".png": "image/png", ".ico": "image/x-icon",
        }
        body = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", types.get(target.suffix, "application/octet-stream"))
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def start_static() -> http.server.ThreadingHTTPServer:
    server = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def wait_port(port: int, timeout: float = 8.0) -> None:
    end = time.time() + timeout
    while time.time() < end:
        with socket.socket() as sock:
            sock.settimeout(0.3)
            if sock.connect_ex(("127.0.0.1", port)) == 0:
                return
        time.sleep(0.1)
    raise RuntimeError(f"port {port} not ready")


def start_relay() -> subprocess.Popen:
    proc = subprocess.Popen(
        ["node", "worker/dev-server.mjs", str(RELAY_PORT)],
        cwd=str(ROOT), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    )
    wait_port(RELAY_PORT)
    return proc


def watch(page, label: str, errors: list) -> None:
    page.on("console", lambda m: errors.append(f"[{label}] console.{m.type}: {m.text}") if m.type == "error" else None)
    page.on("pageerror", lambda e: errors.append(f"[{label}] pageerror: {e}"))


def add_names(page, names) -> None:
    for name in names:
        page.fill("[data-testid=add-input]", name)
        page.press("[data-testid=add-input]", "Enter")
        page.wait_for_timeout(90)


def queue_names(page) -> list[str]:
    return [n.strip() for n in page.locator("#queueList .q-name").all_inner_texts()]


def parse_timer(text: str) -> int:
    m = re.search(r"(\d+):(\d+)", text)
    return int(m.group(1)) * 60 + int(m.group(2)) if m else -1


def main() -> int:
    SHOTS.mkdir(exist_ok=True)
    server = start_static()
    relay = start_relay()
    errors: list[str] = []

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(args=["--disable-features=WebRtcHideLocalIpsWithMdns"])

            # ── 1. 랜딩 ────────────────────────────────────────────────
            section("랜딩 · 데스크톱 1280×800")
            desk = browser.new_context(viewport={"width": 1280, "height": 800}, permissions=["clipboard-read", "clipboard-write"])
            page = desk.new_page()
            watch(page, "desktop", errors)
            page.goto(f"{ORIGIN}/?nosw=1&p2p=0", wait_until="networkidle")
            check(page.locator("#landing").is_visible(), "랜딩이 보인다")
            check("발표 순서" in page.inner_text("#landing h1"), "헤드라인이 보인다")
            check(page.locator(".hero-preview").is_visible(), "데스크톱 미리보기 카드가 보인다")
            check(page.locator("#createForm [data-testid=create-room]").is_visible(), "방 만들기 버튼")
            page.click("#landingTheme")
            check(page.get_attribute("html", "data-theme") == "light", "테마 토글 → 라이트")
            page.click("#landingTheme")
            check(page.get_attribute("html", "data-theme") == "dark", "테마 토글 → 다크")
            page.click("#landingTheme")
            check(page.get_attribute("html", "data-theme") == "auto", "테마 토글 → 자동")
            page.screenshot(path=str(SHOTS / "landing.png"), full_page=True)

            # ── 2. 방 만들기 · 공유 모달 · QR · 복사 ──────────────────────
            section("방 만들기 · 공유 · QR · 링크 복사")
            page.fill("#roomTitle", "12월 팀 데모데이")
            page.click("#landingPresets button[data-sec='180']")
            page.click("[data-testid=create-room]")
            page.wait_for_selector("#shareModal:not([hidden])")
            room = page.evaluate("new URLSearchParams(location.search).get('room')")
            host_key = page.evaluate("new URLSearchParams(location.search).get('host')")
            check(bool(room and re.fullmatch(r"[0-9A-Z]{6}", room)), f"방 코드 생성 {room}")
            check(bool(host_key and len(host_key) >= 32), "hostKey 생성")
            check(page.inner_text("#shareCode") == room, "모달의 방 코드가 URL 과 같다")
            share_link = page.input_value("#shareLink")
            host_link = page.input_value("#hostLink")
            check(f"?room={room}" in share_link and "host=" not in share_link, "참가자 링크에 방 코드만")
            check(f"host={host_key}" in host_link, "관리자 링크에 hostKey")
            check(page.locator("#qrBox svg").count() == 1, "QR SVG 렌더")
            page.locator("#qrBox").screenshot(path=str(SHOTS / "qr.png"))
            try:
                import cv2  # QR 실제 디코드 (있으면)
                img = cv2.imread(str(SHOTS / "qr.png"))
                decoded, _, _ = cv2.QRCodeDetector().detectAndDecode(img)
                check(decoded == share_link, "QR 을 다시 읽으면 참가자 링크와 같다")
            except ImportError:
                print("  · OpenCV 가 없어 QR 디코드 검사는 건너뜀")
            page.click("[data-testid=copy-link]")
            page.wait_for_timeout(250)
            clip = page.evaluate("navigator.clipboard.readText()")
            check(clip == share_link, "복사 버튼이 참가자 링크를 클립보드에 넣는다")
            page.screenshot(path=str(SHOTS / "share.png"))
            page.keyboard.press("Escape")
            check(page.locator("#shareModal").is_hidden(), "Esc 로 모달 닫기")
            check(page.locator("#app").is_visible(), "호스트 화면 진입")
            check(page.inner_text("#roomCode") == room, "상단 방 코드 표시")
            check(page.inner_text("#statusLabel") in ("로컬 모드", "P2P 대기 중"), f"연결 배지 {page.inner_text('#statusLabel')}")

            # ── 3. 명단 · 섞기 · 편집 ────────────────────────────────────
            section("명단 추가 · 일괄 추가 · 섞기 · 편집")
            page.click("#presets button[data-sec='300']")
            add_names(page, ["김서연", "박준호", "이하늘", "최민지", "정우진"])
            check(page.inner_text("[data-testid=queue-count]") == "5", "5명 추가")
            check(queue_names(page)[0] == "김서연", "첫 발표자 표시")

            before = queue_names(page)
            changed = False
            for _ in range(3):
                page.click("[data-testid=shuffle]")
                page.wait_for_timeout(350)
                if queue_names(page) != before:
                    changed = True
                    break
            check(changed, "섞기로 순서가 바뀐다")
            check(page.inner_text("[data-testid=queue-count]") == "5", "섞어도 인원은 같다")

            page.click("#btnBulk")
            page.wait_for_selector("#bulkModal:not([hidden])")
            page.fill("#bulkInput", "1. 강도윤\n2) 윤서아\n- 오지훈")
            check(page.inner_text("#bulkPreview") == "3명", "일괄 추가 미리보기 3명")
            page.click("#bulkAdd")
            page.wait_for_timeout(250)
            check(page.inner_text("[data-testid=queue-count]") == "8", "일괄 추가 후 8명")

            page.once("dialog", lambda d: d.accept())
            page.locator("#queueList .queue-item").last.hover()
            page.locator("#queueList .queue-item").last.locator("[aria-label='삭제']").click()
            page.wait_for_timeout(200)
            check(page.inner_text("[data-testid=queue-count]") == "7", "삭제 후 7명")

            first = queue_names(page)[0]
            page.locator("#queueList .queue-item").first.hover()
            page.locator("#queueList .queue-item").first.locator("[aria-label='이름 수정']").click()
            page.fill("#queueList .q-edit-input", "김서연(리드)")
            page.press("#queueList .q-edit-input", "Enter")
            page.wait_for_timeout(200)
            check(queue_names(page)[0] == "김서연(리드)", "이름 인라인 수정")

            # 순서 이동
            order = queue_names(page)
            page.locator("#queueList .queue-item").first.hover()
            page.locator("#queueList .queue-item").first.locator("[aria-label='아래로']").click()
            page.wait_for_timeout(200)
            check(queue_names(page)[0] == order[1] and queue_names(page)[1] == order[0], "아래로 이동")

            # ── 4. 타이머 ───────────────────────────────────────────────
            section("타이머: 프리셋 · 시작 · 일시정지 · +1분 · 완료 · 되돌리기")
            page.click("#presets button[data-sec='60']")
            page.wait_for_timeout(150)
            check(page.inner_text("[data-testid=timer]") == "01:00", "1분 프리셋 → 01:00")
            current = page.inner_text("[data-testid=speaker-name]")
            page.click("[data-testid=start]")
            page.wait_for_timeout(1500)
            t1 = page.inner_text("[data-testid=timer]")
            check(page.inner_text("#phasePill") == "발표 중", "시작 → 발표 중")
            check(parse_timer(t1) <= 59, f"카운트다운 {t1}")
            page.click("[data-testid=start]")
            paused = page.inner_text("[data-testid=timer]")
            page.wait_for_timeout(1300)
            check(page.inner_text("[data-testid=timer]") == paused, f"일시정지 유지 {paused}")
            check(page.inner_text("#timerUnit") == "일시정지", "일시정지 라벨")
            before_s = parse_timer(paused)
            page.click("[data-testid=extend]")
            page.wait_for_timeout(200)
            after_s = parse_timer(page.inner_text("[data-testid=timer]"))
            check(58 <= after_s - before_s <= 61, f"+1분 반영 {before_s}s → {after_s}s")

            page.click("[data-testid=complete]")
            page.wait_for_timeout(300)
            check(page.inner_text("[data-testid=speaker-name]") != current, "완료 & 다음 → 다음 발표자")
            check(page.locator("#historyCard").is_visible(), "발표 기록 표시")
            check(page.locator("#historyList .history-item").count() >= 1, "기록 1건")
            check(page.locator("#btnUndo").is_visible(), "되돌리기 버튼")
            page.click("#btnUndo")
            page.wait_for_timeout(250)
            check(page.inner_text("[data-testid=speaker-name]") == current, "되돌리기 → 원래 발표자")

            # ── 5. 발표 화면 ─────────────────────────────────────────────
            section("발표 화면(화면공유)")
            page.click("#btnStage")
            page.wait_for_timeout(300)
            check(page.locator("#stageScreen").is_visible(), "발표 화면 열림")
            check(page.inner_text("#ssName") == current, "발표 화면 이름")
            check(page.locator("#ssStrip .ss-chip.is-current").count() == 1, "순서 스트립 현재 표시")
            page.wait_for_timeout(2900)
            opacity = page.evaluate("getComputedStyle(document.querySelector('#ssControls')).opacity")
            check(float(opacity) < 0.1, f"발표 화면 조작 버튼은 잠시 뒤 숨김 (opacity {opacity})")
            page.screenshot(path=str(SHOTS / "stage.png"))
            page.keyboard.press("Escape")
            page.wait_for_timeout(200)
            check(page.locator("#stageScreen").is_hidden(), "Esc 로 발표 화면 닫기")

            # ── 6. 설정 · 릴레이 ─────────────────────────────────────────
            section("설정에서 Worker 입력 → 릴레이 연결")
            page.click("#btnSettings")
            page.wait_for_selector("#settingsModal:not([hidden])")
            page.fill("#workerInput", RELAY)
            page.click("#saveSettings")
            page.wait_for_timeout(900)
            check("릴레이" in page.inner_text("#statusLabel"), f"배지 {page.inner_text('#statusLabel')}")
            check(f"worker=" in page.url, "URL 에 worker 파라미터 유지")

            # ── 7. 릴레이로 두 화면 동기화 (모바일 참가자) ─────────────────
            section("릴레이 동기화 · 모바일 참가자 390×844")
            page.click("[data-testid=share]")
            page.wait_for_selector("#shareModal:not([hidden])")
            share_link = page.input_value("#shareLink")
            check("worker=" in share_link, "참가자 링크에 worker 포함")
            page.keyboard.press("Escape")

            page.click("#presets button[data-sec='300']")
            page.click("[data-testid=start]")
            page.wait_for_timeout(1200)
            host_name = page.inner_text("[data-testid=speaker-name]")
            host_timer = parse_timer(page.inner_text("[data-testid=timer]"))

            mobile_ctx = browser.new_context(
                viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True,
                has_touch=True, user_agent="Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
            )
            phone = mobile_ctx.new_page()
            watch(phone, "mobile", errors)
            phone.goto(f"{share_link}&nosw=1", wait_until="networkidle")
            expect(phone.locator("#statusLabel")).to_have_text(re.compile("릴레이"), timeout=8000)
            check(True, "참가자 배지: 릴레이")
            expect(phone.locator("[data-testid=speaker-name]")).to_have_text(host_name, timeout=8000)
            check(True, "참가자 화면에 같은 발표자")
            phone.wait_for_timeout(1500)
            part_timer = parse_timer(phone.inner_text("[data-testid=timer]"))
            check(abs(part_timer - host_timer) <= 3, f"타이머 동기화 host {host_timer}s / phone {part_timer}s")
            check(phone.inner_text("[data-testid=queue-count]") == "7", "참가자 순서 인원 동일")
            check(phone.locator("#hostControls").is_hidden(), "참가자에게 호스트 조작 숨김")
            check(phone.locator("#participantNote").is_visible(), "참가자 안내 문구")
            check(phone.locator(".card-actions").first.is_hidden(), "참가자에게 섞기/추가 버튼 숨김")
            check(phone.locator(".stage-foot").is_hidden(), "참가자에게 프리셋 숨김")
            phone.screenshot(path=str(SHOTS / "mobile.png"))

            page.click("[data-testid=complete]")
            expect(phone.locator("[data-testid=speaker-name]")).not_to_have_text(host_name, timeout=6000)
            check(True, "호스트 완료 → 참가자 화면도 다음 발표자")
            page.click("[data-testid=start]")
            page.wait_for_timeout(600)
            expect(phone.locator("#phasePill")).to_have_text("발표 중", timeout=6000)
            check(True, "호스트 시작 → 참가자도 발표 중")
            page.wait_for_timeout(900)
            page.screenshot(path=str(SHOTS / "desktop.png"))
            phone.screenshot(path=str(SHOTS / "mobile.png"))

            # 다크 테마 스크린샷
            page.click("#btnTheme")
            page.click("#btnTheme")
            page.wait_for_timeout(350)
            check(page.get_attribute("html", "data-theme") == "dark", "다크 테마 전환")
            page.screenshot(path=str(SHOTS / "desktop-dark.png"))
            page.click("#btnTheme")
            page.click("#btnTheme")
            phone.close()
            mobile_ctx.close()

            # ── 8. P2P 코드 경로 (전송 대역) ──────────────────────────────
            section("P2P 경로 · 두 브라우저 (PeerJS 대역)")
            fake = (ROOT / "tests" / "e2e" / "fake-peerjs.js").read_text()

            def install_fake(context):
                context.route("**/vendor/peerjs.min.js", lambda route: route.fulfill(
                    status=200, content_type="text/javascript; charset=utf-8", body=fake))

            p2p_host_ctx = browser.new_context(viewport={"width": 1280, "height": 800})
            install_fake(p2p_host_ctx)
            p2p_host = p2p_host_ctx.new_page()
            watch(p2p_host, "p2p-host", errors)
            p2p_host.goto(f"{ORIGIN}/?nosw=1", wait_until="load")
            p2p_host.fill("#roomTitle", "P2P 데모")
            p2p_host.click("[data-testid=create-room]")
            p2p_host.wait_for_selector("#shareModal:not([hidden])")
            p2p_room = p2p_host.evaluate("new URLSearchParams(location.search).get('room')")
            p2p_link = p2p_host.input_value("#shareLink")
            p2p_host.keyboard.press("Escape")
            add_names(p2p_host, ["서지우", "한예린", "문태호"])
            p2p_host.click("#presets button[data-sec='180']")
            p2p_host.wait_for_timeout(400)
            check("P2P" in p2p_host.inner_text("#statusLabel"), f"호스트 P2P 대기 {p2p_host.inner_text('#statusLabel')}")

            p2p_guest_ctx = browser.new_context(viewport={"width": 390, "height": 844})
            install_fake(p2p_guest_ctx)
            p2p_guest = p2p_guest_ctx.new_page()
            watch(p2p_guest, "p2p-guest", errors)
            p2p_guest.goto(f"{p2p_link}&nosw=1", wait_until="load")
            expect(p2p_guest.locator("#statusLabel")).to_have_text(re.compile("P2P"), timeout=8000)
            check(True, "참가자 배지: P2P")
            try:
                expect(p2p_guest.locator("[data-testid=speaker-name]")).to_have_text("서지우", timeout=8000)
                check(True, "P2P 로 상태 수신")
            except AssertionError:
                diag = "({status: __turnsync.getStatus(), n: __turnsync.getState()?.speakers.length, conns: __fakePeer.connections.size, log: __fakePeer.log.slice(-12)})"
                print("   host:", p2p_host.evaluate(diag))
                print("   guest:", p2p_guest.evaluate(diag))
                check(False, "P2P 로 상태 수신")
            expect(p2p_host.locator("[data-testid=queue-count]")).to_have_text("3")
            p2p_host.wait_for_timeout(500)
            check(re.search(r"\b1\b", p2p_host.inner_text("#statusBadge")) is not None
                  or "P2P" in p2p_host.inner_text("#statusLabel"), "호스트 배지에 연결 수/상태 표시")
            p2p_host.click("[data-testid=start]")
            expect(p2p_guest.locator("#phasePill")).to_have_text("발표 중", timeout=6000)
            check(True, "P2P 로 타이머 시작 전파")
            p2p_host.wait_for_timeout(1400)
            a = parse_timer(p2p_host.inner_text("[data-testid=timer]"))
            b = parse_timer(p2p_guest.inner_text("[data-testid=timer]"))
            check(abs(a - b) <= 2, f"P2P 타이머 동기화 {a}s / {b}s")
            p2p_host.screenshot(path=str(SHOTS / "desktop-p2p.png"))
            p2p_host_ctx.close()
            p2p_guest_ctx.close()

            # ── 9. 서비스 워커 ──────────────────────────────────────────
            section("서비스 워커 · 오프라인 셸")
            sw_ctx = browser.new_context(viewport={"width": 1280, "height": 800})
            sw_page = sw_ctx.new_page()
            watch(sw_page, "sw", errors)
            sw_page.goto(f"{ORIGIN}/?p2p=0", wait_until="networkidle")
            try:
                ready = sw_page.evaluate("""() => Promise.race([
                    navigator.serviceWorker.ready.then(r => r.active ? r.active.state : 'none'),
                    new Promise(r => setTimeout(() => r('timeout'), 6000)),
                ])""")
                check(ready not in ("timeout", "none"), f"서비스 워커 활성 ({ready})")
                sw_page.reload(wait_until="networkidle")
                check(sw_page.locator("#landing").is_visible(), "재방문 시 랜딩 정상")
            except Exception as exc:  # 서비스 워커는 없어도 앱은 동작한다
                print(f"  · 서비스 워커 확인 건너뜀: {exc}")
            sw_ctx.close()

            browser.close()
    finally:
        relay.terminate()
        try:
            relay.wait(timeout=3)
        except subprocess.TimeoutExpired:
            relay.kill()
        server.shutdown()

    print("\n" + "=" * 60)
    check(not errors, f"콘솔 오류 0 (수집 {len(errors)})")
    for e in errors[:12]:
        print("   ", e)
    print(f"검사 {CHECKS}개 · 실패 {len(FAILURES)}개")
    for f in FAILURES:
        print("  ✗", f)
    print("=" * 60)
    return 1 if FAILURES else 0


if __name__ == "__main__":
    sys.exit(main())
