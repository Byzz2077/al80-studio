// Keymap write planning and the tester's active-layer logic, on a real exported keymap.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { importKeymap, keycodeToNumber, keymapWrites, heldLayerOf, activeLayerFor } from '../src/keymap.js';

let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log('  ok -', name); };
const COLS = 15;
const idx = (row, col) => row * COLS + col;

const file = JSON.parse(readFileSync(new URL('./fixtures/keymap-caps-layer.json', import.meta.url), 'utf8'));
const state = importKeymap(file);
const numbers = state.layers.map((l) => l.map((t) => keycodeToNumber(t)));

console.log('AL80 Studio keymap write + active layer tests\n');

ok('every key in the exported file encodes', () => {
  assert.ok(numbers.every((l) => l.every((n) => n != null)));
});

ok('a keyboard that already matches needs no writes', () => {
  const { writes, unknown } = keymapWrites(state.layers, numbers, COLS);
  assert.equal(writes.length, 0);
  assert.equal(unknown.length, 0);
});

ok('only the keys that differ are written, with their matrix position', () => {
  const onBoard = numbers.map((l) => l.slice());
  onBoard[0][idx(3, 0)] = keycodeToNumber('KC_CAPS'); // Caps Lock still plain on the board
  onBoard[2][idx(2, 8)] = keycodeToNumber('KC_TRNS');
  const { writes } = keymapWrites(state.layers, onBoard, COLS);
  assert.deepEqual(writes.map((w) => [w.layer, w.row, w.col, w.token]),
    [[0, 3, 0, 'LT(2,KC_CAPS)'], [2, 2, 8, 'KC_UP']]);
  assert.equal(writes[0].kc, 0x4239);
});

ok('unknown tokens are reported and skipped', () => {
  const layers = state.layers.map((l) => l.slice());
  layers[0][0] = 'NOT_A_KEY';
  const onBoard = numbers.map((l) => l.slice());
  onBoard[0][0] = 0;
  const { writes, unknown } = keymapWrites(layers, onBoard, COLS);
  assert.equal(writes.length, 0);
  assert.deepEqual(unknown, [{ layer: 0, idx: 0, token: 'NOT_A_KEY' }]);
});

ok('heldLayerOf reads momentary layer keys', () => {
  assert.equal(heldLayerOf('MO(1)'), 1);
  assert.equal(heldLayerOf('LT(2,KC_CAPS)'), 2);
  assert.equal(heldLayerOf('KC_A'), -1);
  assert.equal(heldLayerOf('TG(3)'), -1); // a toggle isn't "held"
});

ok('active layer: nothing held is layer 0', () => {
  assert.equal(activeLayerFor(state.layers, []), 0);
  assert.equal(activeLayerFor(state.layers, [idx(2, 2)]), 0); // W alone
});

ok('active layer: Caps Lock (LT 2) held is layer 2, with W too', () => {
  assert.equal(activeLayerFor(state.layers, [idx(3, 0)]), 2);
  assert.equal(activeLayerFor(state.layers, [idx(3, 0), idx(2, 2)]), 2);
});

ok('active layer: Fn (MO 1) held is layer 1', () => {
  const fn = state.layers[0].indexOf('MO(1)');
  assert.equal(fn, idx(5, 10));
  assert.equal(activeLayerFor(state.layers, [fn]), 1);
});

console.log(`\n# ok\n# pass ${pass}`);
