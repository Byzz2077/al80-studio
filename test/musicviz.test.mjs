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

// ---- Piano ----
const PFFT = 8192;
const nbins = viz.noteBins(SR, PFFT);
// A piano-ish tone: the fundamental plus fading harmonics, over a low noise floor.
function tones(midis, floor = 40) {
  const f = new Uint8Array(PFFT / 2).fill(floor);
  const binHz = SR / PFFT;
  for (const m of midis) {
    const hz = viz.noteHz(m);
    [[1, 230], [2, 190], [3, 160], [4, 130]].forEach(([h, lvl]) => {
      const b = Math.round((hz * h) / binHz);
      for (let d = -1; d <= 1; d++) if (b + d < f.length) f[b + d] = Math.max(f[b + d], lvl - Math.abs(d) * 30);
    });
  }
  return f;
}
const pianoRun = (freq, ms = 400) => {
  const s = viz.newVizState();
  for (let t = 0; t < ms; t += 33) viz.analyseNotes(freq, s, { noteBins: nbins, dt: 33, fall: 0.5, active: true });
  return s;
};
const lit = (s) => [...s.notes].map((v, i) => [i, v]).filter(([, v]) => v > 0.5).map(([i]) => i + viz.PIANO_LOW);

ok('piano: every LED shows a note, rows go up in octaves, columns across the 12 notes', () => {
  assert.equal(viz.LED_NOTE.length, 82);
  const esc = viz.LED_NOTE[0], space = viz.LED_NOTE[73];
  assert.equal(Math.floor(esc / 12), 5, 'F-key row is the top octave');
  assert.equal(Math.floor(space / 12), 0, 'bottom row is the lowest octave');
  const cols = new Set(viz.LED_NOTE.filter((n) => Math.floor(n / 12) === 3).map((n) => n % 12));
  assert.equal(cols.size, 12, 'the middle rows cover all 12 notes');
});

ok('piano: note bins are separate for neighbouring semitones from C3 up', () => {
  for (let n = 12; n < viz.PIANO_NOTES - 1; n++) assert.ok(nbins[n][1] < nbins[n + 1][0] || nbins[n][0] < nbins[n + 1][0], `note ${n}`);
  for (let n = 12; n < viz.PIANO_NOTES - 1; n++) assert.ok(nbins[n][0] !== nbins[n + 1][0], `C3+ notes ${n} and ${n + 1} share a bin`);
});

ok('piano: middle C lights C4 and nothing far from it', () => {
  const on = lit(pianoRun(tones([60])));
  assert.ok(on.includes(60), `lit: ${on}`);
  // its harmonics may show as the C and G above, but not unrelated notes
  for (const m of on) assert.ok([60, 72, 79, 84].includes(m), `unexpected note ${m} in ${on}`);
});

ok('piano: a C major chord lights C, E and G', () => {
  const on = lit(pianoRun(tones([60, 64, 67])));
  for (const m of [60, 64, 67]) assert.ok(on.includes(m), `missing ${m} in ${on}`);
  assert.ok(!on.includes(62) && !on.includes(65), `in-between notes lit: ${on}`);
});

ok('piano: broadband noise lights almost nothing', () => {
  const noisy = Uint8Array.from({ length: PFFT / 2 }, (_, i) => 150 + ((i * 7919) % 23));
  assert.ok(lit(pianoRun(noisy)).length <= 4);
});

ok('piano: the note fades after it stops', () => {
  const s = pianoRun(tones([60]));
  for (let t = 0; t < 1500; t += 33) viz.analyseNotes(new Uint8Array(PFFT / 2).fill(40), s, { noteBins: nbins, dt: 33, fall: 0.5, active: true });
  assert.ok(s.notes[60 - viz.PIANO_LOW] < 0.05);
});

ok('piano renders the lit note on its own key', () => {
  const s = pianoRun(tones([60]));
  const rgb = viz.render(viz.STYLE.PIANO, { active: true, level: 0.5, bands: s.bands }, s, { now: 0, colour: { rainbow: true } });
  const cKeys = viz.LED_NOTE.map((n, i) => [n, i]).filter(([n]) => n === 60 - viz.PIANO_LOW).map(([, i]) => i);
  const dKeys = viz.LED_NOTE.map((n, i) => [n, i]).filter(([n]) => n === 62 - viz.PIANO_LOW).map(([, i]) => i);
  assert.ok(cKeys.length && dKeys.length);
  assert.ok(lum(rgb, cKeys[0]) > 4 * lum(rgb, dKeys[0]));
});

// ---- number of Spectrum bars ----
ok('spectrum bars: 20 bars works and spreads across the board', () => {
  const b20 = viz.bandBins(SR, FFT, 20);
  assert.equal(b20.length, 20);
  assert.equal(viz.bandBins(SR, FFT, 99).length, viz.MAX_BARS);
  const s = viz.newVizState();
  let an;
  const sp20 = (per) => { const f = new Uint8Array(FFT / 2); b20.forEach(([lo, hi], b) => { for (let i = lo; i <= hi; i++) f[i] = per[b]; }); return f; };
  for (let t = 0; t < 3000; t += 33) an = viz.analyse(sp20(new Array(20).fill(140)), wave(0.3), s, { ...opts(t), bins: b20 });
  assert.equal(an.bands.length, 20);
  const rgb = viz.render(viz.STYLE.SPECTRUM, an, s, { now: 3000, colour: { rainbow: true } });
  assert.equal(rgb.length, 246);
});

ok('beats still work with a different number of bars', () => {
  const b10 = viz.bandBins(SR, FFT, 10);
  const s = viz.newVizState(10);
  let beats = 0;
  for (let t = 0; t < 4000; t += 33) {
    const kick = t % 500 < 70;
    const f = new Uint8Array(FFT / 2);
    b10.forEach(([lo, hi], b) => { for (let i = lo; i <= hi; i++) f[i] = b < 2 ? (kick ? 230 : 120) : 140; });
    if (viz.analyse(f, wave(0.3), s, { ...opts(t), bins: b10 }).beat) beats++;
  }
  assert.ok(beats >= 6, `${beats} beats`);
});

ok('Spectrum keeps 14 bars; only "more bars" follows the setting', () => {
  assert.equal(viz.barsFor(viz.STYLE.SPECTRUM, 22), 14);
  assert.equal(viz.barsFor(viz.STYLE.SPECTRUM_FINE, 22), 22);
});

ok('spectrum: with piano-like music (treble falling fast) the right side still lights', () => {
  // per-bin level falls 9 dB per octave above 100 Hz; each band wobbles a few dB per frame
  const binHz = SR / FFT;
  let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const s = viz.newVizState();
  const lit = new Float64Array(82); let frames = 0;
  for (let t = 0; t < 12000; t += 33) {
    const wob = bins.map(() => (rnd() - 0.5) * 8);
    const f = new Uint8Array(FFT / 2);
    bins.forEach(([lo, hi], b) => {
      for (let i = lo; i <= hi; i++) {
        const db = -35 - 9 * Math.max(0, Math.log2((i * binHz) / 100)) + wob[b];
        f[i] = Math.max(0, Math.min(255, Math.round((db - viz.MIN_DB) / (viz.MAX_DB - viz.MIN_DB) * 255)));
      }
    });
    const an = viz.analyse(f, wave(0.3), s, opts(t));
    if (t < 3000) continue;
    const rgb = viz.render(viz.STYLE.SPECTRUM, an, s, { now: t, colour: { rainbow: true } });
    for (let i = 0; i < 82; i++) if (lum(rgb, i) > 150) lit[i]++;
    frames++;
  }
  const share = (pred) => {
    const idx = viz.LED_X.map((x, i) => i).filter((i) => pred(viz.LED_X[i]));
    return idx.reduce((a, i) => a + lit[i], 0) / idx.length / frames;
  };
  const left = share((x) => x < 75), right = share((x) => x >= 170);
  assert.ok(right > left * 0.6, `right ${right.toFixed(2)} vs left ${left.toFixed(2)}`);
});

console.log(`\n${pass} checks passed.`);
