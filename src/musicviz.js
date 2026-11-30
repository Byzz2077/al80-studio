// AL80 Studio — music visuals. Pure, DOM-free, HID-free, unit-testable.
//
// The earlier styles turned every analyser frame into one colour for the whole board. On busy music
// that reads as flicker: brightness pumps on every transient and the colour hops between bands.
// These styles give the sound a shape on the keys instead:
//   Spectrum  bars across the board, bass on the left, treble on the right, rising from the bottom row
//   Spectrum, more bars: the same with a chosen number of bars (8-24)
//   Piano     one key per note: each row is an octave (lowest at the bottom), each column one of the
//             12 notes, so a melody walks across the board and a chord lights its own keys
//   Ripples   a ring spreads out from the middle of the board on each beat
//   Glow      the whole board breathes with the loudness, slowly, no per-transient pumping
// and two whole-board styles carried over from the first version, smoothed:
//   Follow    the colour follows where the sound sits, from red (bass) to violet (treble)
//   One       your colour, with the brightness following the music
// Spectrum and Ripples need the custom firmware's per-key stream (0x49); the whole-board styles are
// one colour per frame, so they also work on stock firmware.
//
// Everything here works on time in milliseconds rather than frame counts, so the look doesn't change
// with the frame rate the host manages to send at.

export const STYLE = Object.freeze({
  FOLLOW: 'follow', ONE: 'one', SPECTRUM: 'spectrum', SPECTRUM_FINE: 'spectrum-fine', PIANO: 'piano',
  RIPPLES: 'ripples', GLOW: 'glow',
});
export const STYLES = Object.freeze([STYLE.FOLLOW, STYLE.ONE, STYLE.SPECTRUM, STYLE.SPECTRUM_FINE, STYLE.PIANO, STYLE.RIPPLES, STYLE.GLOW]);
/** Styles that need a colour per key (custom firmware only). */
export const PER_KEY = Object.freeze(new Set([STYLE.SPECTRUM, STYLE.SPECTRUM_FINE, STYLE.PIANO, STYLE.RIPPLES]));
/** Spectrum keeps 14 bars; the fine version takes the Bars setting. */
export const barsFor = (style, setting) => (style === STYLE.SPECTRUM_FINE ? setting : BANDS);
/** FFT size each style wants: Piano needs fine pitch steps in the low notes, the rest want speed. */
export const fftSizeFor = (style) => (style === STYLE.PIANO ? 8192 : 2048);

// Logical LED order (keyboard.json rgb_matrix.layout), which is the order 0x49 uses.
export const LED_X = Object.freeze([
  0, 19, 34, 49, 63, 82, 97, 112, 127, 146, 161, 175, 190, 209,
  0, 15, 30, 45, 60, 75, 89, 104, 119, 135, 149, 164, 179, 202, 224,
  4, 22, 37, 52, 67, 82, 97, 112, 127, 142, 157, 172, 187, 202, 224,
  5, 26, 41, 56, 71, 86, 101, 116, 131, 146, 161, 176, 190,
  9, 34, 49, 63, 78, 93, 108, 123, 138, 153, 168, 189, 209,
  2, 21, 39, 95, 151, 170, 183, 183, 183, 194, 209, 224,
]);
export const LED_Y = Object.freeze([
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  13, 13, 13, 13, 13, 13, 13, 13, 13, 13, 13, 13, 13, 13, 13,
  26, 26, 26, 26, 26, 26, 26, 26, 26, 26, 26, 26, 26, 26, 26,
  39, 39, 39, 39, 39, 39, 39, 39, 39, 39, 39, 39, 39,
  52, 52, 52, 52, 52, 52, 52, 52, 52, 52, 52, 52, 52,
  64, 64, 64, 64, 64, 64, 60, 62, 64, 64, 64, 64,
]);
export const LED_COUNT = LED_X.length; // 82
const MAX_X = 224, MAX_Y = 64;

export const BANDS = 14;          // default number of Spectrum bars
export const MIN_BARS = 8, MAX_BARS = 24;
const F_LO = 40, F_HI = 14000;
// Analyser byte scale (set analyser.minDecibels/maxDecibels to these in the host).
export const MIN_DB = -100, MAX_DB = -20;
const SPREAD = 0.2;  // a band this far (~16 dB) above/below its average reaches full/empty

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const smoothstep = (x) => { const t = clamp01(x); return t * t * (3 - 2 * t); };

/** Per-run state. */
export function newVizState(bars = BANDS) {
  return {
    bands: new Float32Array(bars),    // smoothed, normalised 0..1
    avg: new Float32Array(bars),      // each band's level over the last few seconds (byte scale 0..1)
    primed: false,
    level: 0,                         // smoothed loudness 0..1
    glow: 0,                          // slower loudness for Glow
    lowPrev: null,                    // previous low-band energy (for beat flux)
    fluxMean: 0, fluxVar: 0,
    lastBeat: -1e9,
    beatCount: 0,
    rings: [],                        // {t0, hue}
    hueDrift: 0,                      // Glow's slowly turning hue (0..255)
    centre: 0.3,                      // Follow: where the sound sits, 0 = bass .. 1 = treble
    raw: new Float32Array(bars),      // this frame's band levels before normalising (byte scale)
    notes: new Float32Array(PIANO_NOTES), // Piano: smoothed level per note
    hueKick: 0,                       // extra hue added on beats, eased in
  };
}

/** FFT bin range for each of `bars` bands, log-spaced between F_LO and F_HI. Carries .binHz. */
export function bandBins(sampleRate, fftSize, bars = BANDS) {
  const n = Math.max(MIN_BARS, Math.min(MAX_BARS, Math.round(bars) || BANDS));
  const binHz = sampleRate / fftSize;
  const maxBin = fftSize / 2 - 1;
  const out = [];
  for (let b = 0; b < n; b++) {
    const f0 = F_LO * Math.pow(F_HI / F_LO, b / n);
    const f1 = F_LO * Math.pow(F_HI / F_LO, (b + 1) / n);
    const lo = Math.max(1, Math.min(maxBin, Math.floor(f0 / binHz)));
    const hi = Math.max(lo, Math.min(maxBin, Math.ceil(f1 / binHz) - 1));
    out.push([lo, hi]);
  }
  out.binHz = binHz;
  return out;
}

// ---- Piano ----
export const PIANO_LOW = 36;                 // C2, the bottom row's first note
export const PIANO_OCTAVES = 6;              // one per row of keys
export const PIANO_NOTES = PIANO_OCTAVES * 12;
const ROW_OF_Y = (y) => (y >= 60 ? 0 : y >= 52 ? 1 : y >= 39 ? 2 : y >= 26 ? 3 : y >= 13 ? 4 : 5);
/** Which note each LED shows: row = octave (bottom lowest), column = one of 12 notes left to right. */
export const LED_NOTE = Object.freeze(LED_X.map((x, i) => ROW_OF_Y(LED_Y[i]) * 12 + Math.min(11, Math.floor(x / MAX_X * 12))));
export const noteHz = (midi) => 440 * Math.pow(2, (midi - 69) / 12);

/** FFT bin range within half a semitone of each piano note. */
export function noteBins(sampleRate, fftSize) {
  const binHz = sampleRate / fftSize;
  const maxBin = fftSize / 2 - 1;
  const out = [];
  for (let n = 0; n < PIANO_NOTES; n++) {
    const f = noteHz(PIANO_LOW + n);
    const lo = Math.max(1, Math.min(maxBin, Math.round(f * Math.pow(2, -1 / 24) / binHz)));
    const hi = Math.max(lo, Math.min(maxBin, Math.round(f * Math.pow(2, 1 / 24) / binHz)));
    out.push([lo, hi]);
  }
  return out;
}

/**
 * Piano: how strongly each note is sounding. A note lights when its pitch stands out as a peak
 * above the notes two and three semitones either side (so broad noise like drums doesn't light
 * everything), isn't just spill from a louder neighbour, and is within ~20 dB of the loudest note.
 * @param {{noteBins:Array, dt:number, fall:number, active:boolean}} o
 */
export function analyseNotes(freq, state, o) {
  const dt = Math.max(1, Math.min(100, o.dt || 33));
  const fallMs = 120 + 780 * clamp01(o.fall == null ? 0.5 : o.fall);
  const e = new Float32Array(PIANO_NOTES);
  let top = 0;
  for (let n = 0; n < PIANO_NOTES; n++) {
    const [lo, hi] = o.noteBins[n];
    let m = 0;
    for (let i = lo; i <= hi; i++) if (freq[i] > m) m = freq[i];
    e[n] = m / 255;
    if (e[n] > top) top = e[n];
  }
  for (let n = 0; n < PIANO_NOTES; n++) {
    let ls = 0, lc = 0;
    for (const d of [-3, -2, 2, 3]) {
      const k = n + d;
      if (k >= 0 && k < PIANO_NOTES) { ls += e[k]; lc++; }
    }
    const local = lc ? ls / lc : 0;
    // A loud note spills into the next semitone's bins, and smears into both neighbours for a moment
    // when it starts. Only the stronger of two neighbouring semitones lights.
    const side = Math.max(n > 0 ? e[n - 1] : 0, n < PIANO_NOTES - 1 ? e[n + 1] : 0);
    const strength = o.active
      ? smoothstep((e[n] - local) / 0.12) * smoothstep((e[n] - (top - 0.3)) / 0.15) * smoothstep((e[n] - 0.15) / 0.15)
        * smoothstep((e[n] - side + 0.015) / 0.015)
      : 0;
    const cur = state.notes[n];
    state.notes[n] = strength > cur
      ? cur + (strength - cur) * Math.min(1, dt / 25)
      : Math.max(strength, cur - dt / fallMs);
  }
  return state.notes;
}

/** RMS of a byte waveform as a fraction of full scale (0..1). */
export function waveRms(wave) {
  let ss = 0;
  for (let i = 0; i < wave.length; i++) { const d = wave[i] - 128; ss += d * d; }
  return wave.length ? clamp01(Math.sqrt(ss / wave.length) / 128) : 0;
}

/**
 * Turn one analyser frame into smoothed band levels, loudness and beats.
 * @param {Uint8Array} freq   getByteFrequencyData (dB-mapped bytes)
 * @param {Uint8Array} wave   getByteTimeDomainData
 * @param {object} o  { bins (from bandBins), now (ms), dt (ms since last frame), threshold (0..1 RMS),
 *                      fall (0..1: 0 = lights drop fast, 1 = they hang on) }
 * @returns {{active:boolean, level:number, glow:number, bands:Float32Array, beat:boolean, beatStrength:number}}
 */
export function analyse(freq, wave, state, o) {
  const dt = Math.max(1, Math.min(100, o.dt || 33));
  const rms = waveRms(wave);
  const threshold = o.threshold == null ? 0.02 : o.threshold;
  const active = rms > threshold;
  // fall 0 → ~120 ms to drop, 1 → ~900 ms
  const fallMs = 120 + 780 * clamp01(o.fall == null ? 0.5 : o.fall);

  // Loudness: fast attack, timed release. Scaled to ordinary playback (RMS ~0.1 at -20 dBFS).
  const target = active ? clamp01(1 - Math.exp(-(rms - threshold) / 0.07)) : 0;
  state.level = target > state.level
    ? state.level + (target - state.level) * Math.min(1, dt / 40)
    : Math.max(target, state.level - dt / fallMs);
  // Glow uses a much slower envelope so it breathes rather than pumps.
  state.glow = target > state.glow
    ? state.glow + (target - state.glow) * Math.min(1, dt / 260)
    : Math.max(target, state.glow - dt / (fallMs * 2.5));

  // Bands: each band is measured against its own average over the last few seconds, so a band at
  // its usual level sits a little under half height and the bars move with what changes. (A shared
  // reference made the kick drum the only thing that ever lit up: per FFT bin, treble in ordinary
  // music is 25-40 dB below the bass.) A band also has to clear an absolute floor to light at all,
  // so empty bands stay dark instead of sitting at "average".
  const bins = o.bins;
  const nb = bins.length;
  if (state.bands.length !== nb) {       // the number of bars changed: start the bands afresh
    state.bands = new Float32Array(nb);
    state.avg = new Float32Array(nb);
    state.raw = new Float32Array(nb);
    state.primed = false;
  }
  const avgRate = Math.min(1, dt / 3000);
  for (let b = 0; b < nb; b++) {
    const [lo, hi] = bins[b];
    let sum = 0;
    for (let i = lo; i <= hi; i++) sum += freq[i];
    const v = sum / ((hi - lo + 1) * 255);
    state.raw[b] = v;
    if (active) {
      if (!state.primed) state.avg[b] = v;
      else state.avg[b] += (v - state.avg[b]) * avgRate;
    }
    // The floor sits just above digital silence (~-96 dB). It used to be ~-80 dB, which in piano or
    // orchestral music (treble rolls off fast) kept the right quarter of the board dark.
    const norm = active ? smoothstep((v - state.avg[b]) / SPREAD + 0.38) * smoothstep((v - 0.05) / 0.12) : 0;
    const cur = state.bands[b];
    state.bands[b] = norm > cur
      ? cur + (norm - cur) * Math.min(1, dt / 30)
      : Math.max(norm, cur - dt / fallMs);
  }
  if (active) state.primed = true;

  // Beats: a jump in low-end energy well above its recent average, at most every 180 ms.
  // the bands up to ~160 Hz (kick drum and bass)
  const binHz = bins.binHz || 23.4;
  let lowHi = 0;
  while (lowHi + 1 < nb && (bins[lowHi + 1][1] + 1) * binHz <= 160) lowHi++;
  let low = 0;
  for (let b = 0; b <= lowHi; b++) {
    const [lo, hi] = bins[b];
    for (let i = lo; i <= hi; i++) low += freq[i];
  }
  low /= 255 * Math.max(1, bins[lowHi][1] - bins[0][0] + 1);
  const flux = state.lowPrev == null ? 0 : Math.max(0, low - state.lowPrev);
  state.lowPrev = low;
  const a = Math.min(1, dt / 500);
  const mean = state.fluxMean, sd = Math.sqrt(Math.max(0, state.fluxVar));
  const now = o.now || 0;
  const beat = active && flux > 0.012 && flux > mean + 1.6 * sd + 0.004 && now - state.lastBeat >= 180;
  const beatStrength = beat ? clamp01((flux - mean) / Math.max(0.01, 4 * sd + 0.02)) : 0;
  if (beat) { state.lastBeat = now; state.beatCount++; }
  state.fluxMean = mean + (flux - mean) * a;
  state.fluxVar = state.fluxVar + ((flux - mean) * (flux - mean) - state.fluxVar) * a;

  return { active, level: state.level, glow: state.glow, bands: state.bands, beat, beatStrength };
}

/** HSV (0..255 each) → [r,g,b] 0..255. */
export function hsvToRgb(h, s, v) {
  h = ((((+h || 0) % 256) + 256) % 256) / 256 * 6;
  s /= 255; v /= 255;
  const i = Math.floor(h), f = h - i;
  const p = v * (1 - s), q = v * (1 - s * f), t = v * (1 - s * (1 - f));
  const [r, g, b] = [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]][i % 6];
  return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
}

/** Band level at a horizontal position (0..1 across the board), linearly between band centres. */
function bandAt(bands, u) {
  const n = bands.length;
  const f = clamp01(u) * (n - 1);
  const i = Math.floor(f), t = f - i;
  return i >= n - 1 ? bands[n - 1] : bands[i] * (1 - t) + bands[i + 1] * t;
}

/**
 * Colour for a position. Rainbow runs red (bass) → violet (treble) across the board; one colour
 * uses the picked hue with a slight lift in lightness toward the top rows.
 */
function hueAt(u, colour) {
  return colour.rainbow ? Math.round(u * 200) : colour.hue;
}

/**
 * Render one frame for the whole board.
 * @param {string} style  STYLE.*
 * @param {ReturnType<typeof analyse>} an
 * @param {object} state  from newVizState
 * @param {{now:number, dt:number, cap:number, colour:{rainbow:boolean, hue:number, sat:number}}} o
 * @returns {Uint8Array} 82*3 RGB bytes in logical LED order
 */
export function render(style, an, state, o) {
  const cap = clamp01(o.cap == null ? 1 : o.cap);
  const colour = o.colour || { rainbow: true, hue: 0, sat: 255 };
  const out = new Uint8Array(LED_COUNT * 3);
  const put = (i, h, s, v) => {
    const [r, g, b] = hsvToRgb(h, s, Math.round(clamp01(v) * cap * 255));
    out[i * 3] = r; out[i * 3 + 1] = g; out[i * 3 + 2] = b;
  };

  if (style === STYLE.SPECTRUM || style === STYLE.SPECTRUM_FINE) {
    for (let i = 0; i < LED_COUNT; i++) {
      const u = LED_X[i] / MAX_X;
      const rowFromBottom = 1 - LED_Y[i] / MAX_Y;        // 0 = bottom row, 1 = F-key row
      const h = bandAt(an.bands, u);
      // Light the column up to its height, with a soft edge at the top of the bar.
      const lit = smoothstep((h - (0.06 + rowFromBottom * 0.8)) / 0.14);
      const v = 0.05 + 0.95 * lit;                         // faint floor so the board isn't black
      put(i, hueAt(u, colour), colour.rainbow ? 255 : colour.sat, v);
    }
    return out;
  }

  if (style === STYLE.PIANO) {
    for (let i = 0; i < LED_COUNT; i++) {
      const note = LED_NOTE[i];
      const pc = note % 12;
      const hue = colour.rainbow ? Math.round(pc * 256 / 12) : colour.hue;
      put(i, hue, colour.rainbow ? 255 : colour.sat, 0.03 + 0.97 * state.notes[note]);
    }
    return out;
  }

  if (style === STYLE.RIPPLES) {
    const now = o.now || 0;
    if (an.beat) {
      const step = 36;
      const hue = colour.rainbow ? (state.beatCount * step) % 256 : colour.hue;
      state.rings.push({ t0: now, hue, strength: 0.55 + 0.45 * an.beatStrength });
      if (state.rings.length > 6) state.rings.shift();
    }
    const LIFE = 900, SPEED = 0.28, WIDTH = 26;            // ms, units/ms, units
    state.rings = state.rings.filter((r) => now - r.t0 < LIFE);
    const baseHue = state.rings.length ? state.rings[state.rings.length - 1].hue
      : (colour.rainbow ? (state.beatCount * 36) % 256 : colour.hue);
    const sat = colour.rainbow ? 255 : colour.sat;
    for (let i = 0; i < LED_COUNT; i++) {
      const dx = LED_X[i] - 112, dy = (LED_Y[i] - 40) * 1.3;
      const d = Math.sqrt(dx * dx + dy * dy);
      let v = 0.04 + 0.16 * an.level;                      // quiet glow between beats
      let h = baseHue;
      let best = 0;
      for (const r of state.rings) {
        const age = now - r.t0;
        const radius = age * SPEED;
        const k = Math.exp(-(((d - radius) / WIDTH) ** 2)) * (1 - age / LIFE) * r.strength;
        if (k > best) { best = k; h = r.hue; }
        v += k;
      }
      put(i, h, sat, v);
    }
    return out;
  }

  // Whole-board styles: one colour for every key.
  const hsv = boardHSV(style, an, state, o);
  const [r, g, b] = hsvToRgb(hsv.hue, hsv.sat, hsv.val);
  for (let i = 0; i < LED_COUNT; i++) { out[i * 3] = r; out[i * 3 + 1] = g; out[i * 3 + 2] = b; }
  return out;
}

/**
 * Glow as a single HSV (also what stock firmware gets). The hue turns once every ~40 s with rainbow
 * colours and eases a step further on each beat, so it changes with the music without hopping.
 */
export function glowHSV(an, state, o) {
  const dt = Math.max(1, Math.min(100, o.dt || 33));
  const cap = clamp01(o.cap == null ? 1 : o.cap);
  const colour = o.colour || { rainbow: true, hue: 0, sat: 255 };
  if (colour.rainbow) {
    state.hueDrift = (state.hueDrift + dt * 256 / 40000) % 256;
    if (an.beat) state.hueKick += 10;
    const ease = Math.min(state.hueKick, dt * 0.04);       // ~40 hue steps per second at most
    state.hueKick -= ease;
    state.hueDrift = (state.hueDrift + ease) % 256;
  }
  const hue = colour.rainbow ? Math.round(state.hueDrift) : colour.hue;
  const val = Math.round((0.12 + 0.88 * an.glow) * cap * 255);
  return { hue, sat: colour.rainbow ? 255 : colour.sat, val };
}

/**
 * Follow: the colour tracks the spectral centre (where the energy sits, on the log band scale),
 * smoothed over ~150 ms so it glides between colours. The first version jumped to the single
 * loudest FFT bin each frame, which on real music hops around constantly. Brightness follows the
 * loudness with a quick rise and the Fade out time.
 */
export function followHSV(an, state, o) {
  const dt = Math.max(1, Math.min(100, o.dt || 33));
  const cap = clamp01(o.cap == null ? 1 : o.cap);
  if (an.active) {
    // Weight each band by how far it sits above the floor, in power terms so loud parts lead.
    let wsum = 0, psum = 0;
    const n = state.raw.length;
    for (let b = 0; b < n; b++) {
      const w = Math.max(0, state.raw[b] - 0.15) ** 2;
      wsum += w; psum += w * (b / (n - 1));
    }
    if (wsum > 0) {
      // Stretch: music's centre lives in roughly the lower two thirds of the bands.
      const target = clamp01((psum / wsum - 0.15) / 0.55);
      state.centre += (target - state.centre) * Math.min(1, dt / 150);
    }
  }
  const hue = Math.round(state.centre * 200);
  return { hue, sat: 255, val: Math.round((0.1 + 0.9 * an.level) * cap * 255) };
}

/** One colour: the picked colour, brightness follows the loudness (quick rise, Fade out time). */
export function oneHSV(an, state, o) {
  const cap = clamp01(o.cap == null ? 1 : o.cap);
  const colour = o.colour || { hue: 0, sat: 255 };
  return { hue: colour.hue ?? 0, sat: colour.sat ?? 255, val: Math.round((0.1 + 0.9 * an.level) * cap * 255) };
}

/** The single colour for a whole-board style (also what stock firmware gets). */
export function boardHSV(style, an, state, o) {
  if (style === STYLE.FOLLOW) return followHSV(an, state, o);
  if (style === STYLE.ONE) return oneHSV(an, state, o);
  return glowHSV(an, state, o);
}
