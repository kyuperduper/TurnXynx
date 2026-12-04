import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeQR } from '../../qr.js';

function formatBitsOf(qr) {
  const size = qr.size;
  let bits = 0;
  const get = (r, c) => qr.modules[r][c] ? 1 : 0;
  const set = (i, v) => { bits |= v << i; };
  for (let i = 0; i <= 5; i += 1) set(i, get(i, 8));
  set(6, get(7, 8));
  set(7, get(8, 8));
  set(8, get(8, 7));
  for (let i = 9; i < 15; i += 1) set(i, get(8, 14 - i));
  return (bits ^ 0x5412) & 0x7fff;
}

test('QR: 짧은 텍스트는 버전 1~2를 고르고 크기가 맞는다', () => {
  const qr = encodeQR('HELLO');
  assert.ok(qr);
  assert.ok(qr.version >= 1 && qr.version <= 2);
  assert.equal(qr.size, 17 + qr.version * 4);
  assert.equal(qr.modules.length, qr.size);
  assert.equal(qr.modules[0].length, qr.size);
});

test('QR: 파인더 패턴·타이밍·다크 모듈', () => {
  const qr = encodeQR('https://kyuperduper.github.io/TurnXynx/?room=AB12CD');
  const { modules, size } = qr;
  for (const [r0, c0] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
    for (let i = 0; i < 7; i += 1) {
      assert.equal(modules[r0][c0 + i], true);
      assert.equal(modules[r0 + 6][c0 + i], true);
      assert.equal(modules[r0 + i][c0], true);
      assert.equal(modules[r0 + i][c0 + 6], true);
    }
    assert.equal(modules[r0 + 1][c0 + 1], false);
    assert.equal(modules[r0 + 3][c0 + 3], true);
  }
  for (let i = 8; i < size - 8; i += 1) {
    assert.equal(modules[6][i], i % 2 === 0, `가로 타이밍 ${i}`);
    assert.equal(modules[i][6], i % 2 === 0, `세로 타이밍 ${i}`);
  }
  assert.equal(modules[size - 8][8], true, '다크 모듈');
});

test('QR: 형식 정보가 M(00) + 선택한 마스크와 일치한다', () => {
  for (const text of ['A', 'hello world', 'https://example.com/?room=ZZZZZZ', '가나다라마바사']) {
    const qr = encodeQR(text);
    const bits = formatBitsOf(qr);
    const ecl = (bits >> 13) & 0b11; // 상위 2비트가 오류정정 레벨
    const mask = (bits >> 10) & 0b111;
    assert.equal(ecl, 0b00, 'M 레벨');
    assert.equal(mask, qr.mask, `마스크 ${text}`);
  }
});

test('QR: 버전 7 이상은 버전 정보 영역을 채운다', () => {
  const longUrl = `https://example.com/TurnXynx/?room=ABCDEF&x=${'a'.repeat(90)}`;
  const qr = encodeQR(longUrl);
  assert.ok(qr);
  assert.ok(qr.version >= 7);
  const size = qr.size;
  let dark = 0;
  for (let r = 0; r < 6; r += 1) {
    for (let c = size - 11; c < size - 8; c += 1) if (qr.modules[r][c]) dark += 1;
  }
  assert.ok(dark > 0, '버전 정보가 비어 있지 않다');
  let dark2 = 0;
  for (let c = 0; c < 6; c += 1) {
    for (let r = size - 11; r < size - 8; r += 1) if (qr.modules[r][c]) dark2 += 1;
  }
  assert.equal(dark, dark2, '두 버전 정보 영역은 같은 값을 담는다');
});

test('QR: 용량을 넘으면 null', () => {
  assert.equal(encodeQR('a'.repeat(400)), null);
});

test('QR: 한글(UTF-8)도 인코딩한다', () => {
  const qr = encodeQR('발표순서 타이머 턴싱크');
  assert.ok(qr);
  assert.ok(qr.version >= 3);
});
