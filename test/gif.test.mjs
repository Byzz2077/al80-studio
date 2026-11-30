import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gifFrameCount, pickFrameIndices } from '../src/gif.js';

let decoderClosed = false;

// We use an explicit mock setup for each test because we're overriding global.ImageDecoder.
// To avoid pollution, we capture the original and restore it (even though it's likely undefined).
const originalImageDecoder = global.ImageDecoder;

test('gifFrameCount returns frameCount and closes decoder', async () => {
  try {
    decoderClosed = false;
    global.ImageDecoder = class ImageDecoder {
      constructor() {
        this.tracks = {
          ready: Promise.resolve(),
          selectedTrack: { frameCount: 42 }
        };
        this.completed = Promise.resolve();
      }
      static isTypeSupported() { return Promise.resolve(true); }
      close() { decoderClosed = true; }
    };

    const file = {
      type: 'image/gif',
      arrayBuffer: async () => new ArrayBuffer(0)
    };

    const count = await gifFrameCount(file);
    assert.equal(count, 42);
    assert.equal(decoderClosed, true);
  } finally {
    global.ImageDecoder = originalImageDecoder;
  }
});

test('gifFrameCount returns 0 when no selectedTrack', async () => {
  try {
    decoderClosed = false;
    global.ImageDecoder = class ImageDecoder {
      constructor() {
        this.tracks = {
          ready: Promise.resolve(),
          selectedTrack: null
        };
        this.completed = Promise.resolve();
      }
      static isTypeSupported() { return Promise.resolve(true); }
      close() { decoderClosed = true; }
    };

    const file = {
      type: 'image/gif',
      arrayBuffer: async () => new ArrayBuffer(0)
    };

    const count = await gifFrameCount(file);
    assert.equal(count, 0);
    assert.equal(decoderClosed, true);
  } finally {
    global.ImageDecoder = originalImageDecoder;
  }
});

test('gifFrameCount throws when unsupported type', async () => {
  try {
    decoderClosed = false;
    global.ImageDecoder = class ImageDecoder {
      static isTypeSupported() { return Promise.resolve(false); }
    };

    const file = {
      type: 'image/gif',
      arrayBuffer: async () => new ArrayBuffer(0)
    };

    await assert.rejects(gifFrameCount(file), /cannot decode/);
    assert.equal(decoderClosed, false);
  } finally {
    global.ImageDecoder = originalImageDecoder;
  }
});

test('pickFrameIndices: a short GIF keeps every frame in either mode', () => {
  assert.deepEqual(pickFrameIndices(5, 160, 'first'), [0, 1, 2, 3, 4]);
  assert.deepEqual(pickFrameIndices(5, 160, 'whole'), [0, 1, 2, 3, 4]);
});

test("pickFrameIndices: 'first' cuts the animation off at the cap", () => {
  assert.deepEqual(pickFrameIndices(10, 4, 'first'), [0, 1, 2, 3]);
});

test("pickFrameIndices: 'whole' spreads the picks over the full GIF", () => {
  assert.deepEqual(pickFrameIndices(10, 4, 'whole'), [0, 2, 5, 7]);
  const picks = pickFrameIndices(320, 160, 'whole');
  assert.equal(picks.length, 160);
  assert.deepEqual(picks.slice(0, 4), [0, 2, 4, 6]); // every 2nd frame
  assert.equal(picks[159], 318); // reaches the end of the loop
  assert.ok(picks.every((v, i) => i === 0 || v > picks[i - 1])); // in order, no repeats
});

test('pickFrameIndices: odd ratios stay in range and in order', () => {
  const picks = pickFrameIndices(1000, 42, 'whole');
  assert.equal(picks.length, 42);
  assert.ok(picks.every((v) => v >= 0 && v < 1000));
  assert.ok(picks.every((v, i) => i === 0 || v > picks[i - 1]));
});
