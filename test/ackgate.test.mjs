// Ack-gated still-image send: missed blocks are counted, a dark screen is woken and retried once,
// and a screen that never answers is an error rather than a silent "saved".
import assert from 'node:assert/strict';
import { connect, disconnect, sendAckGated } from '../src/hid.js';
import { VID, PID, USAGE_PAGE, USAGE } from '../src/protocol.js';

let pass = 0;
const ok = async (name, fn) => { await fn(); pass++; console.log('  ok -', name); };

// A mock keyboard whose screen echoes pixel blocks according to `answer(block, attempt)`.
function makeDevice() {
  const listeners = new Set();
  const dev = {
    vendorId: VID,
    productId: PID,
    collections: [{ usagePage: USAGE_PAGE, usage: USAGE }],
    opened: false,
    productName: 'Mock AL80',
    writes: [],
    answer: () => true,
    async open() { this.opened = true; },
    async close() { this.opened = false; },
    addEventListener(type, fn) { if (type === 'inputreport') listeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'inputreport') listeners.delete(fn); },
    async sendReport(_id, body) {
      const copy = Uint8Array.from(body);
      this.writes.push(copy);
      const isData = copy[0] === 0x41 && !(copy[7] === 0xa5 && copy[8] === 0x5a);
      if (isData && this.answer(copy)) {
        setTimeout(() => {
          const data = new DataView(Uint8Array.from(copy).buffer);
          for (const fn of [...listeners]) fn({ data });
        }, 1);
      }
    },
  };
  return dev;
}

const dev = makeDevice();
Object.defineProperty(globalThis, 'navigator', {
  value: {
    hid: {
      getDevices: async () => [dev],
      requestDevice: async () => [dev],
      addEventListener: () => {},
      removeEventListener: () => {},
    },
  },
  writable: true,
  configurable: true,
});

// announce (control) + N pixel blocks with distinct offsets in bytes 1-2
const control = () => { const p = new Uint8Array(64); p[0] = 0x40; p[7] = 0xa5; p[8] = 0x5a; return p; };
const block = (n) => { const p = new Uint8Array(64); p[0] = 0x41; p[1] = n & 0xff; p[2] = n >> 8; return p; };
const image = (n) => [control(), ...Array.from({ length: n }, (_, i) => block(i * 56))];
const fast = { ackTimeout: 10, announceSettle: 1, setupSettle: 1, wakeDelay: 5 };
const dataWrites = () => dev.writes.filter((w) => w[0] === 0x41).length;

async function run() {
  console.log('AL80 Studio ack-gated send tests\n');
  await connect();

  await ok('every block confirmed: no misses, not asleep', async () => {
    dev.writes = [];
    dev.answer = () => true;
    const r = await sendAckGated(image(5), null, fast);
    assert.equal(r.missed, 0);
    assert.equal(r.blocks, 5);
    assert.equal(r.asleep, false);
    assert.equal(dataWrites(), 5);
  });

  await ok('a block that never confirms is counted, the rest still go out', async () => {
    dev.writes = [];
    dev.answer = (p) => p[1] !== 112; // the third block (offset 112) never echoes
    const r = await sendAckGated(image(5), null, fast);
    assert.equal(r.missed, 1);
    assert.equal(r.blocks, 5);
  });

  await ok('a dark screen stops the first pass early, then the retry succeeds', async () => {
    dev.writes = [];
    let awake = false;
    setTimeout(() => { awake = true; }, 60); // comes up during the wake delay
    dev.answer = () => awake;
    const r = await sendAckGated(image(5), null, { ...fast, wakeDelay: 80 });
    assert.equal(r.missed, 0);
    assert.equal(r.asleep, false);
    // first pass: one block x 4 attempts, then a full pass of 5
    assert.equal(dataWrites(), 4 + 5);
  });

  await ok('a screen that never answers throws instead of reporting a save', async () => {
    dev.writes = [];
    dev.answer = () => false;
    await assert.rejects(() => sendAckGated(image(5), null, fast), /didn't answer/);
    assert.equal(dataWrites(), 8); // two passes, each giving up on the first block
  });

  await disconnect();
  console.log(`\n# ok\n# pass ${pass}`);
}

run().catch((e) => { console.error(e); process.exit(1); });
