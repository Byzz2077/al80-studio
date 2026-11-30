// Key tester protocol: matrix decoding across VIA protocol versions, and the Vial unlock replies.
import assert from 'node:assert/strict';
import {
  buildSwitchMatrixState, decodeSwitchMatrix, parseViaProtocolVersion,
  buildVialUnlockStatus, buildVialUnlockStart, buildVialUnlockPoll, buildVialLock,
  parseVialUnlockStatus, parseVialUnlockPoll,
} from '../src/protocol.js';

let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log('  ok -', name); };
const report = (bytes, fill = 0) => { const r = new Uint8Array(64).fill(fill); r.set(bytes); return r; };

console.log('AL80 Studio key tester protocol tests\n');

const ROWS = 6, COLS = 15; // AL80: two bytes per row

ok('protocol version parses from [0x01, hi, lo]', () => {
  assert.equal(parseViaProtocolVersion(report([0x01, 0x00, 0x09])), 9);
  assert.equal(parseViaProtocolVersion(report([0x01, 0x00, 0x0c])), 12);
  assert.equal(parseViaProtocolVersion(report([0xff])), 0);
  assert.equal(parseViaProtocolVersion(null), 0);
});

ok('matrix request starts with get_keyboard_value / switch_matrix_state', () => {
  assert.deepEqual(Array.from(buildSwitchMatrixState(9).subarray(0, 3)), [0x02, 0x03, 0x00]);
  assert.deepEqual(Array.from(buildSwitchMatrixState(12).subarray(0, 3)), [0x02, 0x03, 0x00]);
});

// W on the AL80 = row 2, col 2 → low byte of row 2, bit 2
ok('protocol 9: rows start at byte 2', () => {
  const r = report([0x02, 0x03]);
  r[2 + 2 * 2 + 1] = 0x04;
  const rows = decodeSwitchMatrix(r, 9, ROWS, COLS);
  assert.equal(rows[2], 1 << 2);
  assert.equal(rows.filter(Boolean).length, 1);
});

ok('protocol 12: rows start at byte 3, after the offset byte', () => {
  const r = report([0x02, 0x03, 0x00]);
  r[3 + 2 * 2 + 1] = 0x04;
  const rows = decodeSwitchMatrix(r, 12, ROWS, COLS);
  assert.equal(rows[2], 1 << 2);
  assert.equal(rows.filter(Boolean).length, 1);
});

ok('reading a protocol-12 reply the old way lights the wrong key (the bug)', () => {
  const r = report([0x02, 0x03, 0x00]);
  r[3 + 2 * 2 + 1] = 0x04;
  const wrong = decodeSwitchMatrix(r, 9, ROWS, COLS);
  assert.equal(wrong[2], 0);
  assert.equal(wrong[3], 0x04 << 8); // shows up a row lower, eight columns over
});

ok('Vial unlock commands use the 0xFE prefix', () => {
  assert.deepEqual(Array.from(buildVialUnlockStatus().subarray(0, 2)), [0xfe, 0x05]);
  assert.deepEqual(Array.from(buildVialUnlockStart().subarray(0, 2)), [0xfe, 0x06]);
  assert.deepEqual(Array.from(buildVialUnlockPoll().subarray(0, 2)), [0xfe, 0x07]);
  assert.deepEqual(Array.from(buildVialLock().subarray(0, 2)), [0xfe, 0x08]);
});

ok('unlock status: locked board with Esc (0,0) + Left Ctrl (5,0)', () => {
  const s = parseVialUnlockStatus(report([0, 0, 0, 0, 5, 0], 0xff));
  assert.deepEqual(s, { unlocked: false, inProgress: false, keys: [{ row: 0, col: 0 }, { row: 5, col: 0 }] });
  assert.equal(parseVialUnlockStatus(report([1, 0, 0, 0, 5, 0], 0xff)).unlocked, true);
});

ok('unlock status: stock firmware answers are rejected', () => {
  assert.equal(parseVialUnlockStatus(report([0xff], 0x00)), null); // VIA id_unhandled
  assert.equal(parseVialUnlockStatus(report([0xfe, 0x05])), null); // plain echo
  assert.equal(parseVialUnlockStatus(null), null);
});

ok('unlock poll: counter counts down while the keys are held', () => {
  assert.deepEqual(parseVialUnlockPoll(report([0, 1, 37])), { unlocked: false, inProgress: true, counter: 37 });
  assert.equal(parseVialUnlockPoll(report([1, 0, 0])).unlocked, true);
  assert.equal(parseVialUnlockPoll(report([0xfe, 0x07])), null);
});

console.log(`\n# ok\n# pass ${pass}`);
