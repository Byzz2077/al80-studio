// Music visuals: band layout, beat detection, and that each style draws what it says it does.
// Run: node test/musicviz.test.mjs
import assert from 'node:assert/strict';
import * as viz from '../src/musicviz.js';

let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log('  ok -', name); };
console.log('AL80 Studio music visual tests\n');

const SR = 48000, FFT = 2048;
const bins = viz.bandBins(SR, FFT);
const wave = (amp) => Uint8Array.from({ length: FFT }, (_, i) => 128 + Math.round(amp * 127 * Math.sin(i / 7)));
const silentWave = new Uint8Array(FFT).fill(128);
// A spectrum with a given byte level per band (whole band filled).
function spectrum(perBand) {
  const f = new Uint8Array(FFT / 2);
  bins.forEach(([lo, hi], b) => { for (let i = lo; i <= hi; i++) f[i] = perBand[b]; });
  return f;
}
const lum = (rgb, i) => rgb[i * 3] + rgb[i * 3 + 1] + rgb[i * 3 + 2];
const opts = (now, dt = 33) => ({ bins, now, dt, threshold: 0.02, fall: 0.5 });

ok('bands are log-spaced, ascending, inside the spectrum', () => {
  assert.equal(bins.length, viz.BANDS);
  for (let b = 1; b < bins.length; b++) assert.ok(bins[b][0] >= bins[b - 1][0]);
  assert.ok(bins[0][0] >= 1);
  assert.ok(bins[bins.length - 1][1] <= FFT / 2 - 1);
  // the low bands are narrow, the high ones wide
  assert.ok(bins[1][1] - bins[1][0] < bins[12][1] - bins[12][0]);
});

ok('LED tables cover all 82 LEDs', () => {
  assert.equal(viz.LED_X.length, 82);
  assert.equal(viz.LED_Y.length, 82);
});

ok('silence: nothing lit beyond the faint floor, no beats', () => {
  const s = viz.newVizState();
  let beats = 0, an;
  for (let t = 0; t < 2000; t += 33) {
    an = viz.analyse(new Uint8Array(FFT / 2), silentWave, s, opts(t));
    if (an.beat) beats++;
  }
  assert.equal(beats, 0);
  assert.equal(an.level, 0);
  const rgb = viz.render(viz.STYLE.SPECTRUM, an, s, { now: 2000, colour: { rainbow: true } });
  assert.equal(rgb.length, 82 * 3);
  for (let i = 0; i < 82; i++) assert.ok(lum(rgb, i) <= 3 * 14, `LED ${i} too bright in silence`);
});

ok('a kick every 500 ms is found as a beat, close to every time', () => {
  const s = viz.newVizState();
  const beats = [];
  for (let t = 0; t < 6000; t += 33) {
    const sinceKick = t % 500;
    const kick = sinceKick < 70;
    const per = Array.from({ length: viz.BANDS }, (_, b) => (b < 3 ? (kick ? 230 : 120) : 140));
    const an = viz.analyse(spectrum(per), wave(0.3), s, opts(t));
    if (an.beat) beats.push(t);
  }
  assert.ok(beats.length >= 10 && beats.length <= 13, `found ${beats.length} beats`);
  for (let i = 1; i < beats.length; i++) assert.ok(beats[i] - beats[i - 1] >= 400, 'beats too close together');
});

ok('steady music with no kick finds no beats', () => {
  const s = viz.newVizState();
  let beats = 0;
  for (let t = 0; t < 4000; t += 33) {
    const per = Array.from({ length: viz.BANDS }, () => 150 + ((t / 33) % 3));
    if (viz.analyse(spectrum(per), wave(0.3), s, opts(t)).beat) beats++;
  }
  assert.ok(beats <= 1, `${beats} false beats`);
});

ok('spectrum: when the bass gets louder, the left side rises from the bottom row up', () => {
  const s = viz.newVizState();
  let an;
  // a few seconds of an even mix, then the bass jumps up
  for (let t = 0; t < 4000; t += 33) an = viz.analyse(spectrum(new Array(viz.BANDS).fill(140)), wave(0.3), s, opts(t));
  for (let t = 4000; t < 4300; t += 33) {
    const per = Array.from({ length: viz.BANDS }, (_, b) => (b < 4 ? 210 : 140));
    an = viz.analyse(spectrum(per), wave(0.35), s, opts(t));
  }
  const rgb = viz.render(viz.STYLE.SPECTRUM, an, s, { now: 4300, colour: { rainbow: true } });
  const avg = (pred) => {
    const idx = viz.LED_X.map((x, i) => i).filter((i) => pred(viz.LED_X[i], viz.LED_Y[i]));
    return idx.reduce((sum, i) => sum + lum(rgb, i), 0) / idx.length;
  };
  assert.ok(avg((x) => x < 50) > avg((x) => x > 170) * 1.5, 'left should be brighter than right');
  assert.ok(avg((x, y) => x < 50 && y >= 52) >= avg((x, y) => x < 50 && y === 0), 'bottom at least as lit as top');
});

ok('spectrum: an even, steady mix fills every column partway', () => {
  const s = viz.newVizState();
  let an;
  for (let t = 0; t < 4000; t += 33) an = viz.analyse(spectrum(new Array(viz.BANDS).fill(140)), wave(0.3), s, opts(t));
  for (let b = 0; b < viz.BANDS; b++) assert.ok(an.bands[b] > 0.15 && an.bands[b] < 0.6, `band ${b} at ${an.bands[b]}`);
});

ok('spectrum: bands with nothing in them stay dark', () => {
  const s = viz.newVizState();
  let an;
  for (let t = 0; t < 3000; t += 33) {
    const per = Array.from({ length: viz.BANDS }, (_, b) => (b < 5 ? 180 : 0));
    an = viz.analyse(spectrum(per), wave(0.3), s, opts(t));
  }
  for (let b = 6; b < viz.BANDS; b++) assert.ok(an.bands[b] < 0.05, `band ${b} at ${an.bands[b]}`);
});

ok('glow: loudness that jumps every frame moves the brightness only gently', () => {
  const s = viz.newVizState();
  let prev = null, worst = 0;
  for (let t = 0; t < 4000; t += 33) {
    const loud = (t / 33) % 2 === 0;
    const an = viz.analyse(spectrum(new Array(viz.BANDS).fill(loud ? 200 : 120)), wave(loud ? 0.5 : 0.08), s, opts(t));
    const { val } = viz.glowHSV(an, s, { dt: 33, colour: { rainbow: false, hue: 10, sat: 255 } });
    if (prev != null && t > 1000) worst = Math.max(worst, Math.abs(val - prev));
    prev = val;
  }
  assert.ok(worst <= 12, `brightness jumped ${worst}/255 in one frame`);
});

ok('glow with one colour keeps that hue', () => {
  const s = viz.newVizState();
  const an = viz.analyse(spectrum(new Array(viz.BANDS).fill(180)), wave(0.3), s, opts(0));
  assert.equal(viz.glowHSV(an, s, { dt: 33, colour: { rainbow: false, hue: 99, sat: 200 } }).hue, 99);
});

ok('ripples: a beat starts at the middle and reaches the edges later', () => {
  const s = viz.newVizState();
  const an = { active: true, level: 0.2, glow: 0.2, bands: new Float32Array(viz.BANDS), beat: true, beatStrength: 1 };
  viz.render(viz.STYLE.RIPPLES, an, s, { now: 0, colour: { rainbow: true } });
  const quiet = { ...an, beat: false };
  const middle = viz.LED_X.findIndex((x, i) => x === 116 && viz.LED_Y[i] === 39);
  const edge = 0; // Esc, top left
  const early = viz.render(viz.STYLE.RIPPLES, quiet, s, { now: 60, colour: { rainbow: true } });
  const late = viz.render(viz.STYLE.RIPPLES, quiet, s, { now: 420, colour: { rainbow: true } });
  assert.ok(lum(early, middle) > lum(early, edge));
  assert.ok(lum(late, edge) > lum(early, edge));
  const gone = viz.render(viz.STYLE.RIPPLES, quiet, s, { now: 2000, colour: { rainbow: true } });
  assert.ok(lum(gone, middle) < lum(early, middle) / 2, 'the ring fades out');
});

ok('brightness cap scales every style', () => {
  const s = viz.newVizState();
  let an;
  for (let t = 0; t < 1000; t += 33) an = viz.analyse(spectrum(new Array(viz.BANDS).fill(230)), wave(0.6), s, opts(t));
  for (const style of viz.STYLES) {
    const full = viz.render(style, an, viz.newVizState(), { now: 1000, cap: 1, colour: { rainbow: true } });
    const half = viz.render(style, an, viz.newVizState(), { now: 1000, cap: 0.5, colour: { rainbow: true } });
    const max = (a) => a.reduce((m, v) => Math.max(m, v), 0);
    assert.ok(max(half) <= Math.ceil(max(full) / 2) + 1, `${style} ignores the cap`);
  }
});

ok('hsvToRgb hits the primaries', () => {
  assert.deepEqual(viz.hsvToRgb(0, 255, 255), [255, 0, 0]);
  assert.deepEqual(viz.hsvToRgb(85, 255, 255).map((v) => v > 240), [false, true, false]);
  assert.deepEqual(viz.hsvToRgb(0, 0, 255), [255, 255, 255]);
});

ok('follow: bass-heavy sound is red-ish, treble-heavy sound is blue-ish, and it glides', () => {
  const run = (per) => {
    const s = viz.newVizState();
    let hsv, prev = null, worst = 0;
    for (let t = 0; t < 2000; t += 33) {
      const an = viz.analyse(spectrum(per), wave(0.3), s, opts(t));
      hsv = viz.followHSV(an, s, { dt: 33 });
      if (prev != null) worst = Math.max(worst, Math.abs(hsv.hue - prev));
      prev = hsv.hue;
    }
    return { hue: hsv.hue, worst };
  };
  const bass = run(Array.from({ length: viz.BANDS }, (_, b) => (b < 4 ? 220 : 60)));
  const treble = run(Array.from({ length: viz.BANDS }, (_, b) => (b > 9 ? 220 : 60)));
  assert.ok(bass.hue < 50, `bass hue ${bass.hue}`);
  assert.ok(treble.hue > 140, `treble hue ${treble.hue}`);
  assert.ok(bass.worst <= 45 && treble.worst <= 45, 'hue jumped in one frame');
});

ok('follow: a frame-to-frame flip between bass and treble does not flash colours', () => {
  const s = viz.newVizState();
  let prev = null, worst = 0;
  for (let t = 0; t < 3000; t += 33) {
    const flip = (t / 33) % 2 === 0;
    const per = Array.from({ length: viz.BANDS }, (_, b) => ((flip ? b < 4 : b > 9) ? 220 : 60));
    const hsv = viz.followHSV(viz.analyse(spectrum(per), wave(0.3), s, opts(t)), s, { dt: 33 });
    if (prev != null && t > 500) worst = Math.max(worst, Math.abs(hsv.hue - prev));
    prev = hsv.hue;
  }
  assert.ok(worst <= 40, `hue swung ${worst} in one frame`);
});

ok('one colour keeps the picked colour and follows the loudness', () => {
  const s = viz.newVizState();
  const quiet = viz.oneHSV(viz.analyse(spectrum(new Array(viz.BANDS).fill(0)), silentWave, s, opts(0)), s, { colour: { hue: 200, sat: 180 } });
  let loud;
  for (let t = 33; t < 600; t += 33) loud = viz.oneHSV(viz.analyse(spectrum(new Array(viz.BANDS).fill(200)), wave(0.5), s, opts(t)), s, { colour: { hue: 200, sat: 180 } });
  assert.equal(loud.hue, 200);
  assert.equal(loud.sat, 180);
  assert.ok(loud.val > quiet.val + 120, `${quiet.val} → ${loud.val}`);
});

ok('whole-board styles paint every key the same', () => {
  const s = viz.newVizState();
  const an = viz.analyse(spectrum(new Array(viz.BANDS).fill(180)), wave(0.3), s, opts(0));
  for (const style of [viz.STYLE.FOLLOW, viz.STYLE.ONE, viz.STYLE.GLOW]) {
    const rgb = viz.render(style, an, s, { now: 0, colour: { rainbow: false, hue: 30, sat: 255 } });
    for (let i = 1; i < 82; i++) assert.deepEqual([rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]], [rgb[0], rgb[1], rgb[2]]);
  }
});

console.log(`\n${pass} checks passed.`);
