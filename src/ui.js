// AL80 Studio — UI shell. Vanilla ES module, no framework, no build step.
//
// WebHID only works over a secure context: serve this over HTTPS or from
// http://localhost / http://127.0.0.1. Opening index.html via file:// will NOT
// expose navigator.hid, and Connect will fail. GitHub Pages (HTTPS) is fine.
//
// Only Chrome / Edge (Chromium 89+) ship WebHID today.

import * as proto from './protocol.js';
import * as hid from './hid.js';
import * as image from './image.js';
import * as gif from './gif.js';
import * as keymap from './keymap.js';
import * as spotify from './nowplaying/spotify.js';
import { render as renderNowPlayingCard } from './nowplaying/card.js';
import { loadArtRGB } from './nowplaying/albumart.js';
import * as weather from './weather/weather.js';
import { render as renderWeatherCard } from './weather/card.js';
import * as slots from './slots.js';
import * as effects from './effects.js';
import * as music from './music.js';
import * as viz from './musicviz.js';

// ---- tiny DOM helpers -------------------------------------------------------
const PALETTE_MODES = new Set(['cycle', 'breathe', 'strobe']);

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Persist a control's value to localStorage and restore it on load. Preferences only — this
// never auto-sends to the device, it just remembers the UI choice across reloads. onRestore
// lets the caller re-sync a dependent display (e.g. a slider's <output>) after restoring.
function persist(el, key, onRestore) {
  if (!el) return;
  const k = 'al80.pref.' + key;
  try {
    const saved = localStorage.getItem(k);
    if (saved != null) {
      if (el.type === 'checkbox') el.checked = saved === 'true';
      else el.value = saved;
      onRestore?.(el);
    }
  } catch { /* storage unavailable */ }
  el.addEventListener('change', () => {
    try { localStorage.setItem(k, el.type === 'checkbox' ? String(el.checked) : el.value); } catch { /* ignore */ }
  });
}

// Same idea as persist(), but for a radio GROUP (a set of inputs sharing a name). Restores the
// checked radio by value on load and saves on change. onRestore lets the caller re-run whatever the
// radios drive (e.g. applyDest) so dependent display isn't stale — restore does NOT fire a change.
function persistRadio(name, key, onRestore) {
  const radios = $$(`input[name="${name}"]`);
  if (!radios.length) return;
  const k = 'al80.pref.' + key;
  try {
    const saved = localStorage.getItem(k);
    if (saved != null) {
      const match = radios.find((r) => r.value === saved);
      if (match && !match.checked) { match.checked = true; onRestore?.(); }
    }
  } catch { /* storage unavailable */ }
  radios.forEach((r) => r.addEventListener('change', () => {
    if (r.checked) { try { localStorage.setItem(k, r.value); } catch { /* ignore */ } }
  }));
}

function setStatus(el, msg, kind = '') {
  el.textContent = msg || '';
  el.className = 'statusline' + (kind ? ' ' + kind : '');
}

/** Normalize whatever hid.onStatus hands us into {state, text}. */
function normalizeStatus(s) {
  // Accepts a string ('connected'), a boolean, or an object {connected, message/state}.
  if (typeof s === 'string') {
    const connected = /connect(ed)?/i.test(s) && !/dis/i.test(s);
    return { connected, state: s, text: s.charAt(0).toUpperCase() + s.slice(1) };
  }
  if (typeof s === 'boolean') {
    return { connected: s, state: s ? 'connected' : 'disconnected', text: s ? 'Connected' : 'Disconnected' };
  }
  const o = s || {};
  const connected = o.connected ?? (o.state ? /connected/i.test(o.state) : false);
  return {
    connected,
    state: o.state || (connected ? 'connected' : 'disconnected'),
    text: o.message || o.text || (connected ? 'Connected' : 'Disconnected'),
  };
}

// ---- device log -------------------------------------------------------------
// Every command this app sends gets a timestamped line. The device is write-only
// (hid.send returns {sent, ms} — no reply is exposed), so we log what we sent and
// the outcome. window.__al80log mirrors the entries for live debugging in DevTools.
window.__al80log = window.__al80log || [];

// ---- how Studio writes times and dates ------------------------------------------
// The browser's own formats follow its language, which for many people in Europe is US English:
// 07:44 PM and 11/30. Studio formats them itself instead: 24-hour unless the Clock tab's 12-hour box
// is ticked, and day-first unless "Month first" is chosen (default: month first only for US time zones).
const pad2 = (n) => String(n).padStart(2, '0');
const uses12h = () => !!document.getElementById('clock12hr')?.checked;
function monthFirst() {
  const sel = document.getElementById('dateOrder');
  if (sel) return sel.value === 'mdy';
  try { return /^America\//.test(Intl.DateTimeFormat().resolvedOptions().timeZone); } catch { return false; }
}
function fmtTime(d, seconds = true) {
  const s = seconds ? ':' + pad2(d.getSeconds()) : '';
  if (!uses12h()) return `${pad2(d.getHours())}:${pad2(d.getMinutes())}${s}`;
  return `${d.getHours() % 12 || 12}:${pad2(d.getMinutes())}${s} ${d.getHours() < 12 ? 'AM' : 'PM'}`;
}
function fmtDate(d) {
  return monthFirst()
    ? `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}/${d.getFullYear()}`
    : `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}.${d.getFullYear()}`;
}
const fmtDateTime = (d) => `${fmtDate(d)} ${fmtTime(d, false)}`;

function devLog(label, info = {}) {
  const now = new Date();
  const entry = {
    t: now.toISOString(),
    time: fmtTime(now),
    label,
    ...info, // { packets, ok, ms, error, reply? }
  };
  window.__al80log.push(entry);
  renderLogEntry(entry);
  return entry;
}

function renderLogEntry(entry) {
  const list = $('#logList');
  const countEl = $('#logCount');
  if (!list) return;
  const li = document.createElement('li');
  li.className = entry.error ? 'err' : entry.ok ? 'ok' : '';

  const time = document.createElement('span');
  time.className = 'log-time';
  time.textContent = entry.time;

  const msg = document.createElement('span');
  msg.className = 'log-msg';
  const parts = [entry.label];
  if (typeof entry.packets === 'number') parts.push(`${entry.packets} pkt${entry.packets === 1 ? '' : 's'}`);
  if (entry.error) parts.push('FAILED: ' + entry.error);
  else if (typeof entry.ms === 'number') parts.push(`ok in ${Math.round(entry.ms)}ms`);
  else if (entry.ok) parts.push('ok');
  if (entry.reply != null) parts.push('reply: ' + entry.reply);
  msg.textContent = parts.join(' · ');
  msg.title = msg.textContent;

  li.append(time, msg);
  list.appendChild(li);
  list.scrollTop = list.scrollHeight;
  if (countEl) countEl.textContent = String(window.__al80log.length);
}

function setupDeviceLog() {
  const clearBtn = $('#logClear');
  if (!clearBtn) return;
  clearBtn.addEventListener('click', () => {
    window.__al80log.length = 0;
    $('#logList').innerHTML = '';
    $('#logCount').textContent = '0';
  });
}

// ---- global connected state -------------------------------------------------
let connected = false;

function reflectConnection() {
  $$('.device-action').forEach((el) => {
    el.disabled = !connected;
  });
  // Mirror connection onto #app so CSS can gate device-only chrome (the live device bar).
  document.querySelector('#app')?.toggleAttribute('data-connected', connected);
  const gate = $('#lcdGate');
  if (gate) gate.hidden = connected;
  // if we just disconnected, stop clock sync, any running slideshow cycle, and any lighting effect
  if (!connected) {
    stopClockSync();
    slideshowCtl.stop();
    lightingFxCtl.stop();
    keymapTesterCtl.stop();
    nowPlayingCtl.stop();
    weatherCtl.stop();
  }
  nowPlayingCtl.sync?.(); // refresh Now Playing button gating on every connection change
  weatherCtl.sync?.();    // and the weather tab's status/self-arm
}

// Wrap a device action: catch errors (incl. the single-opener one), log, surface.
async function guardedSend(label, statusEl, packets, opts = {}) {
  try {
    const res = await hid.send(packets, { gap: 0, ...opts });
    devLog(label, { packets: packets.length, ok: true, ms: res && res.ms, reply: res && res.reply });
    return true;
  } catch (err) {
    const msg = (err && err.message) || String(err);
    devLog(label, { packets: packets.length, error: msg });
    if (statusEl) setStatus(statusEl, 'Send failed: ' + msg, 'err');
    return false;
  }
}

// ---- VIA request/response ---------------------------------------------------
// The LCD/lighting path is write-only, but VIA keymap reads need the device's
// reply, which arrives on an 'inputreport' event. hid.js exposes the open
// HIDDevice via getDevice(); we attach a one-shot listener here, send the
// request, and resolve with the reply bytes. Defensive by construction: a
// match() predicate filters out unrelated reports (the firmware multiplexes LCD
// + VIA on one channel), and a timeout rejects rather than hanging the UI if the
// firmware never answers a given command.
//
// e.data is a DataView over the report BODY (report id 0 is unnumbered, so it's
// not present). VIA replies echo the request's command byte(s) in data[0..].
function viaTransact(requestReport, match, timeoutMs = 600) {
  const dev = hid.getDevice && hid.getDevice();
  if (!dev || !dev.opened) return Promise.reject(new Error('Not connected.'));
  return new Promise((resolve, reject) => {
    let settled = false;
    const onReport = (e) => {
      const d = new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength);
      if (match(d)) { finish(); resolve(d); }
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      dev.removeEventListener('inputreport', onReport);
      clearTimeout(timer);
    };
    const timer = setTimeout(() => {
      finish();
      reject(new Error('VIA read timed out (no reply from device)'));
    }, timeoutMs);
    dev.addEventListener('inputreport', onReport);
    hid.send([requestReport]).catch((err) => { finish(); reject(err); });
  });
}

// GIF/animation send with the vendor's per-bank/per-frame pacing (hid.sendGif). Chunking would
// break that timing, so this uses the dedicated GIF transport. The device needs those pauses to
// commit each bank; without them, GIFs render as garbage bars. Slower on purpose (seconds).
// Firmware with a sleep mode (the AL80 open firmware) powers the screen off when idle and reports
// that in its 0x4C diagnostic: byte 60, bit 1. Any report wakes the keyboard, but the screen needs
// a moment to start, and an upload sent before that is lost. Stock firmware doesn't answer 0x4C, so
// the probe is skipped for the rest of the session after the first silence.
const SCREEN_BOOT_MS = 2000;
let diagProbe = { device: null, supported: true };
async function wakeScreenIfDark() {
  const dev = hid.getDevice && hid.getDevice();
  if (diagProbe.device !== dev) diagProbe = { device: dev, supported: true };
  if (!diagProbe.supported) return false;
  let d;
  try {
    d = await viaTransact([0x4c], (x) => x[0] === 0x4c, 200);
  } catch {
    diagProbe.supported = false;
    return false;
  }
  if (d.length > 60 && (d[60] & 0x02)) {
    await sleep(SCREEN_BOOT_MS);
    return true;
  }
  return false;
}

async function sendGifWithProgress(label, statusEl, packets, onFraction) {
  const start = performance.now();
  try {
    if (await wakeScreenIfDark() && statusEl) setStatus(statusEl, 'Woke the screen — sending…');
    await hid.sendGif(packets, onFraction);
    devLog(label, { packets: packets.length, ok: true, ms: performance.now() - start });
    return true;
  } catch (err) {
    const msg = (err && err.message) || String(err);
    devLog(label, { packets: packets.length, error: msg });
    if (statusEl) setStatus(statusEl, 'Send failed: ' + msg, 'err');
    return false;
  }
}

// Still-image send that ACK-gates each pixel block (hid.sendAckGated) — the fix for picture-page
// banding/white. Blasting drops bytes; waiting for each block's echo doesn't. Separate from
// a chunked/gap-0 send because that is exactly what causes the drops.
async function sendAckGatedWithProgress(label, statusEl, packets, onFraction) {
  const start = performance.now();
  try {
    if (await wakeScreenIfDark() && statusEl) setStatus(statusEl, 'Woke the screen — sending…');
    const res = await hid.sendAckGated(packets, onFraction);
    if (res && res.missed > 0) {
      devLog(label, { packets: packets.length, missed: res.missed, blocks: res.blocks, ms: performance.now() - start });
      if (statusEl) {
        setStatus(statusEl, `Sent, but ${res.missed} of ${res.blocks} image blocks weren't confirmed by the screen, ` +
          'so parts of the picture may be wrong. Send it again.', 'err');
      }
      return false;
    }
    devLog(label, { packets: packets.length, ok: true, ms: performance.now() - start });
    return true;
  } catch (err) {
    const msg = (err && err.message) || String(err);
    devLog(label, { packets: packets.length, error: msg });
    if (statusEl) setStatus(statusEl, 'Send failed: ' + msg, 'err');
    return false;
  }
}

// ---- init -------------------------------------------------------------------
function init() {
  if (!hid.isSupported()) {
    renderUnsupported();
    return;
  }
  setupHeader();
  setupSections();
  setupTabs();
  setupNowShowing();
  setupDeviceLog();
  setupClockTab();
  setupImageTab();
  setupGifTab();
  setupSlideshowTab();
  setupNowPlayingTab();
  setupWeatherTab();
  setupLightingTab();
  setupClearActions();
  setupKeymap();
  setupSlots();
  setupEasterEgg();
  setupScreenPreview();
  setupLightingTabs();
  setupAccent();
  reflectConnection();
}

// Easter egg: press "?" (outside a text field) to open the GitHub repo.
function setupEasterEgg() {
  document.addEventListener('keydown', (e) => {
    if (e.key !== '?' || e.ctrlKey || e.metaKey || e.altKey) return;
    const tag = document.activeElement && document.activeElement.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    window.open('https://github.com/snackdriven/al80-studio', '_blank', 'noopener');
  });
}

function renderUnsupported() {
  document.body.innerHTML = `
    <div class="unsupported">
      <h1>Use Chrome or Edge</h1>
      <p>AL80 Studio talks to your keyboard over WebHID, which only works in
      Chromium browsers (Chrome, Edge, or similar). Open this page in one of those,
      served over HTTPS or localhost.</p>
    </div>`;
}

// ---- header / connection ----------------------------------------------------
function setupHeader() {
  const dot = $('#statusDot');
  const text = $('#statusText');
  const btn = $('#connectBtn');
  const warn = $('#connectWarn');

  async function toggleConnect() {
    try {
      if (connected) {
        await hid.disconnect();
      } else {
        dot.dataset.state = 'connecting';
        text.textContent = 'Connecting…';
        await hid.connect();
      }
    } catch (err) {
      const msg = (err && err.message) || String(err);
      dot.dataset.state = 'error';
      text.textContent = msg;
      if (warn) warn.hidden = false;
      devLog('Connect', { error: msg });
    }
  }

  hid.onStatus((s) => {
    const n = normalizeStatus(s);
    const was = connected;
    connected = n.connected;
    dot.dataset.state = n.connected ? 'connected' : (n.state === 'error' ? 'error' : 'disconnected');
    text.textContent = n.text;
    btn.textContent = n.connected ? 'Disconnect' : 'Connect';
    if (warn) warn.hidden = n.connected; // contextual: only shown while disconnected
    if (n.connected && !was) {
      devLog('Connected', { ok: true });
      setNowShowing('unknown'); // fresh connect — app can't read device state back
      showDeviceFacts();
    }
    if (!n.connected && was) devLog('Disconnected', {});
    if (!n.connected) { const f = $('#deviceFacts'); if (f) f.hidden = true; }
    if (!n.connected) setNowShowing('unknown');
    reflectConnection();
  });

  btn.addEventListener('click', toggleConnect);

  // Reflect an already-open device (e.g. after reload with a granted device).
  try {
    if (hid.getDevice && hid.getDevice()) {
      connected = true;
      if (warn) warn.hidden = true;
      setNowShowing('unknown');
      reflectConnection();
      showDeviceFacts();
    }
  } catch { /* ignore */ }
}

// The GIF preview runs a setInterval; the tab/section handlers pause it when the GIF
// panel isn't visible so it doesn't keep repainting a hidden canvas. setupGifTab fills
// these in. gifVisible() tells the handlers whether the GIF panel is currently showing.
const gifPreviewCtl = { start() {}, stop() {} };
const gifVisible = () =>
  document.querySelector('#app')?.dataset.section === 'lcd' &&
  document.querySelector('.panel[data-panel="gif"]')?.hidden === false;

// The Slideshow auto-cycle runs a setInterval that fires "next picture" on the device.
// It must never run while the panel is hidden or the device is disconnected, so the
// tab/section/connection handlers stop it (mirrors gifPreviewCtl). setupSlideshowTab
// fills in stop(). slideshowVisible() tells the handlers whether the panel is showing.
const slideshowCtl = { stop() {} };
const slideshowVisible = () =>
  document.querySelector('#app')?.dataset.section === 'lcd' &&
  document.querySelector('.panel[data-panel="slideshow"]')?.hidden === false;

// A software lighting effect (strobe / cycle / breathe) is a host-driven color loop that streams
// save-less color reports over the connection. Exactly one runs at a time. Like the slideshow cycle,
// it must stop when the Lighting panel is hidden or the device disconnects; setupLightingTab fills
// stop() in. lightingVisible() tells the handlers whether the panel is currently showing.
const lightingFxCtl = { stop() {} };
const lightingVisible = () =>
  document.querySelector('#app')?.dataset.section === 'lighting';

// ---- put the keyboard's own lighting back after a Studio animation ----------------------------
// Animations stream save-less colours, so the saved effect is still in the keyboard's EEPROM, but
// its live state is left on whatever frame came last. Before an animation starts, Studio reads the
// effect, speed, colour and brightness the keyboard is running; when it stops, Studio sends them back
// (also save-less). Per-key music never needs this: the firmware drops its live override on its own.
// A manual change in the Lighting controls forgets the snapshot, so Stop never undoes it.
let heldLighting = null;
let lightingOps = Promise.resolve();
const queueLighting = (fn) => (lightingOps = lightingOps.catch(() => {}).then(fn).catch(() => {}));

async function readLighting(fw) {
  if (fw === 'custom') {
    // VialRGB get_mode: [08 41 effLo effHi speed hue sat val]
    const d = await viaTransact([0x08, 0x41], (x) => x[0] === 0x08 && x[1] === 0x41, 400);
    return { fw, effect: d[2] | (d[3] << 8), speed: d[4], hue: d[5], sat: d[6], val: d[7] };
  }
  const get = (id) => viaTransact(proto.buildLightGet(id), (x) => x[0] === 0x08 && x[1] === 0x03 && x[2] === id, 400);
  const b = await get(proto.LIGHT.BRIGHTNESS);
  const e = await get(proto.LIGHT.EFFECT);
  const sp = await get(proto.LIGHT.SPEED);
  const c = await get(proto.LIGHT.COLOR);
  return { fw, val: b[3], effect: e[3], speed: sp[3], hue: c[3], sat: c[4] };
}
/** Remember the current lighting, unless an earlier animation already did. */
function holdLighting(fw) {
  return queueLighting(async () => {
    if (heldLighting || !connected) return;
    heldLighting = await readLighting(fw).catch(() => null);
  });
}
/** Put the remembered lighting back, after `after` (the last frame in flight) has gone out. */
function releaseLighting(after) {
  return queueLighting(async () => {
    await Promise.resolve(after).catch(() => {});
    const h = heldLighting;
    heldLighting = null;
    if (!h || !connected) return;
    const packets = h.fw === 'custom'
      ? [proto.buildVialRGBMode(h.effect, { speed: h.speed, hue: h.hue, sat: h.sat, val: h.val })]
      : [proto.buildLightSet(proto.LIGHT.EFFECT, [h.effect]), proto.buildLightSet(proto.LIGHT.SPEED, [h.speed]),
        proto.buildLightSet(proto.LIGHT.COLOR, [h.hue, h.sat]), proto.buildLightSet(proto.LIGHT.BRIGHTNESS, [h.val])];
    await hid.send(packets, { gap: 0 });
  });
}
/** The user chose new lighting by hand: don't restore the old one over it. */
function forgetHeldLighting() { heldLighting = null; }

// The keymap key tester polls the switch-matrix state on an interval. Like the
// lighting effect, it must stop when the Keymap section is hidden or the device
// disconnects; setupKeymap fills stop() in.
const keymapTesterCtl = { stop() {} };
const keymapVisible = () => document.querySelector('#app')?.dataset.section === 'keymap';

// WAI-ARIA tab keyboard support: Left/Right/Up/Down + Home/End move between tabs and
// activate them; a roving tabindex means Tab enters the tablist at the selected tab
// (not every tab). Delegated on the container so it survives rebuilt tabs (layers).
function wireTablistArrows(container) {
  if (!container) return;
  container.addEventListener('keydown', (e) => {
    const tabs = [...container.querySelectorAll('[role="tab"]')];
    const i = tabs.indexOf(document.activeElement);
    if (i < 0) return;
    let j;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') j = (i + 1) % tabs.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') j = (i - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') j = 0;
    else if (e.key === 'End') j = tabs.length - 1;
    else return;
    e.preventDefault();
    tabs[j].focus();
    tabs[j].click();
  });
}
function rovingTabindex(tabs) {
  tabs.forEach((t) => { t.tabIndex = t.getAttribute('aria-selected') === 'true' ? 0 : -1; });
}

// ---- top-level sections (LCD / Keymap) --------------------------------------
function setupSections() {
  const app = $('#app');
  const btns = $$('.section-btn');
  const panels = $$('[data-section-panel]');
  btns.forEach((b) => {
    b.addEventListener('click', () => {
      const name = b.dataset.section;
      app.dataset.section = name;
      btns.forEach((x) => x.setAttribute('aria-selected', String(x === b)));
      rovingTabindex(btns);
      panels.forEach((p) => { p.hidden = p.dataset.sectionPanel !== name; });
      if (gifVisible()) gifPreviewCtl.start(); else gifPreviewCtl.stop();
      if (!slideshowVisible()) slideshowCtl.stop();
      if (!lightingVisible()) lightingFxCtl.stop();
      if (!keymapVisible()) keymapTesterCtl.stop();
      if (nowPlayingVisible()) nowPlayingCtl.start?.(); else nowPlayingCtl.stop(); // self-arming with the tab/section
      if (weatherVisible()) weatherCtl.start?.(); else weatherCtl.stop();
    });
  });
  rovingTabindex(btns);
  wireTablistArrows($('.sections'));
}

// ---- LCD content sub-tabs ----------------------------------------------------
function setupTabs() {
  const tabs = $$('.tab');
  const panels = $$('.panel[data-panel]');
  tabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      const name = tab.dataset.tab;
      tabs.forEach((t) => t.setAttribute('aria-selected', String(t === tab)));
      rovingTabindex(tabs);
      panels.forEach((p) => { p.hidden = p.dataset.panel !== name; });
      if (name === 'gif') gifPreviewCtl.start(); else gifPreviewCtl.stop();
      if (name !== 'slideshow') slideshowCtl.stop();
      if (name !== 'lighting') lightingFxCtl.stop();
      // Now-playing and weather both keep running across LCD tabs; each start() stops the other
      // (mutual exclusion), and a real send from another tab or leaving the section hands off the screen.
      if (name === 'nowplaying') nowPlayingCtl.start?.();
      else if (name === 'weather') weatherCtl.start?.();
    });
  });
  rovingTabindex(tabs);
  wireTablistArrows($('.tabs'));
}

// ---- the screen in the rail ---------------------------------------------------
// Each Screen tool marks its preview with [data-screen]. The preview of the open tool is moved into
// the rail's bezel so the screen stays in view while the controls change; the others wait in their
// panels behind a comment marker. The rail keeps showing the last Screen tool in Lighting and Keys.
function setupScreenPreview() {
  const slot = $('#screenSlot');
  const caption = $('#screenCaption');
  if (!slot) return;
  const byTab = new Map();
  const homes = new Map();
  $$('[data-screen]').forEach((node) => {
    const panel = node.closest('.panel[data-panel]');
    if (!panel) return;
    const mark = document.createComment(' screen preview ');
    node.before(mark);
    homes.set(node, mark);
    byTab.set(panel.dataset.panel, node);
  });
  let shown = null;
  function show(node) {
    if (node === shown) return;
    if (shown) homes.get(shown).after(shown);
    shown = node || null;
    if (shown) slot.appendChild(shown);
    slot.dataset.empty = String(!shown);
    if (caption) caption.textContent = (shown && shown.dataset.screenCaption) || 'Screen preview';
  }
  const sync = () => {
    const open = $$('.panel[data-panel]').find((p) => !p.hidden);
    if (open) show(byTab.get(open.dataset.panel));
  };
  $$('.tab').forEach((t) => t.addEventListener('click', sync));
  sync();

  // Give Now Playing a card before the first track arrives.
  const np = $('#npPreview');
  if (np) {
    try { drawFrame(np.getContext('2d'), renderNowPlayingCard({ title: 'Nothing playing', artist: 'Spotify', progress: 0, paused: true })); }
    catch { /* the placeholder is cosmetic */ }
  }
}

// ---- lighting sub-tabs --------------------------------------------------------
function setupLightingTabs() {
  const tabs = $$('.ltab');
  const panels = $$('.lpanel[data-lpanel]');
  tabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      tabs.forEach((t) => t.setAttribute('aria-selected', String(t === tab)));
      rovingTabindex(tabs);
      panels.forEach((p) => { p.hidden = p.dataset.lpanel !== tab.dataset.ltab; });
    });
  });
  rovingTabindex(tabs);
  wireTablistArrows($('.ltabs'));
}

// ---- accent follows the keyboard's lighting colour ------------------------------
// The colour is lifted into a readable lightness range against the dark UI, and text placed on it
// switches between near-black and white by luminance.
function accentFrom(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return null;
  const n = parseInt(m[1], 16);
  let r = (n >> 16) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h = 0, s = 0, l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h /= 6;
  }
  l = Math.min(0.82, Math.max(0.58, l));
  s = Math.min(s, 0.9);
  const hue = (p, q, t) => {
    if (t < 0) t += 1; if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  if (s === 0) { r = g = b = l; } else {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
    r = hue(p, q, h + 1 / 3); g = hue(p, q, h); b = hue(p, q, h - 1 / 3);
  }
  const lin = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const lum = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  const css = (k) => Math.round(k * 255);
  return {
    accent: `rgb(${css(r)} ${css(g)} ${css(b)})`,
    press: `rgb(${css(r * 0.85)} ${css(g * 0.85)} ${css(b * 0.85)})`,
    ink: lum > 0.28 ? '#121315' : '#ffffff',
  };
}
function setupAccent() {
  const input = $('#lightColor');
  if (!input) return;
  const apply = () => {
    const a = accentFrom(input.value);
    if (!a) return;
    const root = document.documentElement.style;
    root.setProperty('--accent', a.accent);
    root.setProperty('--accent-press', a.press);
    root.setProperty('--accent-ink', a.ink);
  };
  input.addEventListener('input', apply);
  input.addEventListener('change', apply);
  apply();
}

// ---- one-shot device facts on connect ---------------------------------------------
// Asked once per connection, never polled: any report wakes the keyboard from idle.
async function showDeviceFacts() {
  const out = $('#deviceFacts');
  if (!out) return;
  out.hidden = true;
  await sleep(300);
  if (!connected) return;
  const d = await viaTransact([0x4c], (x) => x[0] === 0x4c, 300).catch(() => null);
  if (!d || d.length <= 61 || !d[61]) return; // stock firmware doesn't answer
  const state = ['', ', charging', ', full'][d[59]] || '';
  out.textContent = `Open firmware build ${d[61]}. Battery ${d[58]}%${state}.`;
  out.hidden = false;
}

// The Now Playing live push is a host-driven poll loop that re-renders + pushes the card when the
// Spotify track (or play/pause) changes. Like the lighting effect, it must stop when the tab is left
// or the device disconnects; setupNowPlayingTab fills stop() in.
const nowPlayingCtl = { stop() {} };
const nowPlayingVisible = () =>
  document.querySelector('#app')?.dataset.section === 'lcd' &&
  document.querySelector('.panel[data-panel="nowplaying"]')?.hidden === false;

// Weather is the second ambient-display feature and shares the same "one screen, one owner"
// constraint as now-playing — they cannot both drive the picture page. It self-arms on its own tab
// exactly like now-playing; setupWeatherTab fills start/stop/sync in. Declared at module scope (next
// to nowPlayingCtl) so each setup can reference the other for the mutual-exclusion handoff.
const weatherCtl = { stop() {} };
const weatherVisible = () =>
  document.querySelector('#app')?.dataset.section === 'lcd' &&
  document.querySelector('.panel[data-panel="weather"]')?.hidden === false;

// Per-tab file loaders, registered by each setup*Tab so the Recents "Load into tab" action can drop
// a cached source back into the editor. Keyed by tab name ('picture' | 'gif'). Assigned at init.
const tabLoaders = {};

// ---- Now Showing bar --------------------------------------------------------
// Tracks the last view THIS app set. 'unknown' on fresh connect (write-only device).
let lastView = 'unknown';

// Live ownership of the picture/main slot. While npLive is true the device bar reads a live label +
// readout, and the picture/main slot cards show a live badge instead of a stale thumbnail. Set by
// slotsLive() from either the Now Playing loop or the Weather loop; read by setNowShowing + the card
// render. liveKind names WHICH feature owns it ('np' | 'weather') so the bar/cards label it right.
let npLive = false;
let npTrack = null;
let liveKind = 'np';

// The live readout labels per owner: the bar title, the slot-card badge, and its fallback sub-line.
const LIVE_LABELS = {
  np: { bar: '▶ Now Playing', card: '▶ Now Playing (live)', fallbackSub: 'streaming from Spotify' },
  weather: { bar: '☀ Weather', card: '☀ Weather (live)', fallbackSub: 'showing local weather' },
};

const NS_SEGMENTS = {
  clock: { view: proto.VIEW.HOMEPAGE, label: 'Clock' },
  picture: { view: proto.VIEW.PICTURE, label: 'Picture' },
  gif: { view: proto.VIEW.GIF, label: 'GIF' },
};

function setNowShowing(which) {
  lastView = which;
  // While Now Playing owns the bar (npLive), don't clobber its label or its pressed segment — a push
  // still calls setNowShowing('picture') to track the view, but the live state must win. lastView is
  // recorded above so renderBarLive can restore the normal readout when NP stops.
  if (npLive) return;
  $$('.ns-chip').forEach((seg) => {
    seg.setAttribute('aria-pressed', String(seg.dataset.view === which));
  });
  const stateEl = $('#nsState');
  if (stateEl) stateEl.textContent = which === 'unknown' ? 'unknown' : NS_SEGMENTS[which].label;
}

function setupNowShowing() {
  $$('.ns-chip').forEach((seg) => {
    seg.addEventListener('click', async () => {
      // The Now Playing / Weather chips (data-live) don't send a firmware VIEW opcode — they ARM a
      // live push loop that owns the picture page. The controllers self-guard and stop each other, so
      // just hand off; the pressed state follows liveKind via renderBarLive once the loop claims the slot.
      const live = seg.dataset.live;
      if (live) {
        if (live === 'weather') weatherCtl.start?.(); else nowPlayingCtl.start?.();
        return;
      }
      const key = seg.dataset.view;
      const spec = NS_SEGMENTS[key];
      if (!spec) return;
      // Switching to a static view means you're done with the live push — stop it so the loop
      // doesn't keep overwriting your view, and so the npLive guard releases and the bar updates.
      if (npLive) nowPlayingCtl.stop?.();
      weatherCtl.stop?.(); // weather also drives the picture page — a manual view switch takes it over
      const ok = await guardedSend(`View → ${spec.label}`, null, proto.buildView(spec.view), { gap: 1 });
      if (ok) setNowShowing(key);
    });
  });
  setNowShowing('unknown');
}

// ---- clock ------------------------------------------------------------------
let clockSyncTimer = null;
let clockLiveTimer = null; // 1s UI ticker for the live-time hero (not the device sync)

/** The "Set a different time" fields as a Date, or null with a reason when they don't parse. */
function readClockDate() {
  const t = ($('#clockTime').value || '').trim();
  const d = ($('#clockDate').value || '').trim();
  const tm = /^(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?\s*([ap]\.?m\.?)?$/i.exec(t);
  if (!tm) return { error: 'Type the time as hours:minutes, e.g. 19:44 or 19:44:30.' };
  let h = +tm[1];
  const pm = tm[4] && /^p/i.test(tm[4]);
  if (tm[4]) h = (h % 12) + (pm ? 12 : 0);
  const parts = d.split(/[^0-9]+/).filter(Boolean).map(Number);
  if (parts.length !== 3) return { error: monthFirst() ? 'Type the date as month/day/year, e.g. 11/30/2026.' : 'Type the date as day.month.year, e.g. 30.11.2026.' };
  let Y, M, D;
  if (parts[0] > 999) [Y, M, D] = parts;                 // 2026-11-30 always works too
  else if (monthFirst()) [M, D, Y] = parts;
  else [D, M, Y] = parts;
  if (Y < 100) Y += 2000;
  const date = new Date(Y, M - 1, D, h, +tm[2], +(tm[3] || 0));
  if (h > 23 || +tm[2] > 59 || date.getMonth() !== M - 1 || date.getDate() !== D) return { error: "That date or time doesn't exist." };
  return { date };
}

function stopClockSync() {
  if (clockSyncTimer) {
    clearInterval(clockSyncTimer);
    clockSyncTimer = null;
    const cb = $('#clockSync');
    if (cb) cb.checked = false;
  }
  const badge = $('#syncBadge');
  if (badge) badge.hidden = true;
}

function setupClockTab() {
  const statusEl = $('#clockStatus');
  const is12 = $('#clock12hr');
  const badge = $('#syncBadge');
  persist(is12, 'clock12hr');

  // default to now — both fields in LOCAL time. toISOString() gives a UTC date that
  // disagrees with the local time field by a day in the evening in the Americas, which
  // then pushed the wrong calendar day to the keyboard.
  const dateOrder = $('#dateOrder');
  if (dateOrder) {
    try {
      dateOrder.value = /^America\//.test(Intl.DateTimeFormat().resolvedOptions().timeZone) ? 'mdy' : 'dmy';
    } catch { /* keep day first */ }
    persist(dateOrder, 'dateOrder');
  }
  const fillManual = () => {
    const now = new Date();
    $('#clockTime').value = `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`;
    $('#clockDate').value = fmtDate(now);
    $('#clockDate').placeholder = monthFirst() ? '11/30/2026' : '30.11.2026';
  };
  fillManual();
  dateOrder?.addEventListener('change', () => { fillManual(); renderLive(); });

  // Live-time hero — the thing Send pushes, ticking every second. Mirrors the 12/24h toggle so
  // flipping it visibly changes the readout (that's the format that gets sent to the board).
  const liveEl = $('#clockLive');
  const liveDateEl = $('#clockLiveDate');
  // Match the LCD home page: firmware-drawn HH:MM + the date, no seconds and no AM/PM chrome.
  // 12-hour just drops the leading zero on the hour (no meridiem); 24-hour pads it.
  function renderLive() {
    const d = new Date();
    const mm = pad2(d.getMinutes());
    const h = is12.checked ? (d.getHours() % 12 || 12) : pad2(d.getHours());
    liveEl.textContent = `${h}:${mm}`;
    liveDateEl.textContent = d.toLocaleDateString(monthFirst() ? 'en-US' : 'en-GB', { weekday: 'short', month: 'short', day: 'numeric' });
  }
  renderLive();
  is12.addEventListener('change', renderLive); // reflect the toggle immediately, not on the next tick
  // setupClockTab runs once, but guard anyway so we never stack ticking intervals.
  if (!clockLiveTimer) clockLiveTimer = setInterval(renderLive, 1000);

  async function sendOnce(useNow = false) {
    let date = new Date();
    if (!useNow) {
      const r = readClockDate();
      if (r.error) { setStatus(statusEl, r.error, 'err'); return false; }
      date = r.date;
    }
    const packets = proto.clockFromDate(date, is12.checked);
    setStatus(statusEl, 'Sending clock…');
    const ok = await guardedSend('Clock set', statusEl, packets, { gap: 1 });
    if (!ok) return false;
    // Show it: the clock lives on the Homepage view. Switch so it's visible.
    if (!await guardedSend('View → Clock', statusEl, proto.buildView(proto.VIEW.HOMEPAGE), { gap: 1 })) return false;
    setNowShowing('clock');
    setStatus(statusEl, `Clock set to ${fmtTime(date, false)}, ${fmtDate(date)}.`, 'ok');
    return true;
  }

  // Primary action is "push the time on my computer right now" — the 99% case. clock takes the screen.
  $('#clockSendOnce').addEventListener('click', () => { nowPlayingCtl.stop(); weatherCtl.stop(); sendOnce(true); });
  // Secondary: push whatever's in the manual Time/Date fields (staging a photo, setting ahead).
  $('#clockSendManual').addEventListener('click', () => { nowPlayingCtl.stop(); weatherCtl.stop(); sendOnce(false); });

  $('#clockSync').addEventListener('change', async (e) => {
    if (e.target.checked) {
      // Clock (home page) and Now Playing (picture page) both drive the screen — one owner at a
      // time. Clock-sync switches the view home every 60s, which would yank the screen off a live
      // now-playing card, so starting the sync stops now-playing (the Show-bar view switch already
      // stops it the same way).
      nowPlayingCtl.stop?.();
      weatherCtl.stop?.(); // clock-sync flips the view home every 60s — it can't co-own the screen with weather either
      stopClockSync();
      e.target.checked = true;
      if (!await sendOnce(true)) {
        e.target.checked = false;
        if (badge) badge.hidden = true;
        return;
      }
      if (!e.target.checked) return;
      clockSyncTimer = setInterval(() => sendOnce(true), 60000);
      if (badge) badge.hidden = false;
      setStatus(statusEl, 'Syncing every 60s…', 'ok');
    } else {
      stopClockSync();
      setStatus(statusEl, 'Sync stopped.');
    }
  });
}

// ---- picture (was "image") --------------------------------------------------
function setupImageTab() {
  const statusEl = $('#imageStatus');
  const previewImg = $('#imagePreview');
  const fileInput = $('#imageFile');
  const drop = $('#imageDrop');
  const nameEl = $('#imageName');
  let currentFile = null;

  const controls = {
    fit: $('#imageFit'),
    brightness: $('#imageBrightness'),
    contrast: $('#imageContrast'),
    saturation: $('#imageSaturation'),
    gray: $('#imageGray'),
    dither: $('#imageDither'),
  };

  // range value read-outs
  const outs = {
    brightness: $('#imageBrightnessOut'),
    contrast: $('#imageContrastOut'),
    saturation: $('#imageSaturationOut'),
  };

  // Remember the editor settings across reloads (UI only — never auto-sends; readOpts reads the
  // restored values at send time). Sliders re-sync their <output> via onRestore so it isn't stale.
  persist(controls.fit, 'imageFit');
  persist(controls.brightness, 'imageBrightness', (el) => { outs.brightness.textContent = el.value + '%'; });
  persist(controls.contrast, 'imageContrast', (el) => { outs.contrast.textContent = el.value + '%'; });
  persist(controls.saturation, 'imageSaturation', (el) => { outs.saturation.textContent = el.value + '%'; });
  persist(controls.gray, 'imageGray');
  persist(controls.dither, 'imageDither');

  // opts: sliders are percentages where 100 = neutral, passed as factors (1.0 = neutral).
  function readOpts() {
    return {
      fit: controls.fit.value,
      brightness: +controls.brightness.value / 100,
      contrast: +controls.contrast.value / 100,
      saturation: +controls.saturation.value / 100,
      grayscale: controls.gray.checked,
      dither: controls.dither.checked,
    };
  }

  const previewLabel = $('#imagePreviewLabel');
  const destNote = $('#picDestNote');
  const readDest = () => document.querySelector('input[name="picDest"]:checked')?.value || 'main';

  // Reflect the chosen destination in the preview size/label/note, then re-render.
  function applyDest() {
    if (readDest() === 'main') {
      previewLabel.innerHTML = 'Preview (96&times;64 main page)';
      previewImg.style.width = '288px'; previewImg.style.height = '192px'; // inline beats the #imagePreview CSS rule
      destNote.textContent = 'Shows beside the clock on the home screen.';
    } else {
      previewLabel.innerHTML = 'Preview (96&times;160 picture page)';
      previewImg.style.width = '144px'; previewImg.style.height = '240px';
      destNote.textContent = 'Fills the picture view with your image.';
    }
    refreshPreview();
  }

  let previewTimer = null;
  async function refreshPreview() {
    if (!currentFile) return;
    try {
      const url = readDest() === 'main'
        ? await image.previewMainPageDataURL(currentFile, readOpts())
        : await image.previewDataURL(currentFile, readOpts());
      previewImg.src = url;
    } catch (err) {
      setStatus(statusEl, 'Preview failed: ' + ((err && err.message) || err), 'err');
    }
  }
  function schedulePreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(refreshPreview, 120);
  }
  $$('input[name="picDest"]').forEach((r) => r.addEventListener('change', applyDest));
  persistRadio('picDest', 'picDest'); // restore the chosen destination (applyDest below reflects it)
  applyDest(); // set the initial label/note

  // Several images can be chosen at once. The picture page stores up to 16, so all of them go there;
  // beside the clock holds one, so only the one being previewed is sent.
  let queue = [];
  const queueEl = $('#imageQueue');
  const sendBtn = $('#imageSend');
  const isImage = (f) => !f.type || f.type.startsWith('image/');

  function renderQueue() {
    if (!queueEl) return;
    queueEl.innerHTML = '';
    queueEl.hidden = queue.length < 2;
    queue.forEach((q, i) => {
      const t = el('div', 'queue-thumb' + (q.file === currentFile ? ' selected' : ''));
      const pick = el('button', 'queue-pick');
      pick.type = 'button';
      pick.title = `Preview ${q.file.name}`;
      const img = el('img'); img.src = q.url; img.alt = q.file.name;
      pick.appendChild(img);
      pick.addEventListener('click', () => { currentFile = q.file; nameEl.textContent = q.file.name; renderQueue(); refreshPreview(); });
      const rm = el('button', 'slide-remove', '×');
      rm.type = 'button';
      rm.title = `Remove ${q.file.name}`;
      rm.setAttribute('aria-label', `Remove ${q.file.name}`);
      rm.addEventListener('click', () => {
        URL.revokeObjectURL(q.url);
        queue.splice(i, 1);
        if (q.file === currentFile) currentFile = queue[0] ? queue[0].file : null;
        nameEl.textContent = currentFile ? currentFile.name : '';
        if (!currentFile) previewImg.removeAttribute('src');
        renderQueue(); updateSendLabel(); refreshPreview();
      });
      t.append(pick, rm);
      queueEl.appendChild(t);
    });
  }
  function updateSendLabel() {
    const many = queue.length > 1;
    sendBtn.textContent = many && readDest() !== 'main' ? `Send ${queue.length} pictures` : 'Send and show';
    if (many) {
      nameEl.textContent = readDest() === 'main'
        ? `${queue.length} images chosen. Beside the clock holds one: the one you're previewing is sent. Choose Picture page to send them all.`
        : `${queue.length} images chosen. Click one to preview it; the adjustments apply to all.`;
    }
  }
  $$('input[name="picDest"]').forEach((r) => r.addEventListener('change', updateSendLabel));

  function loadFiles(files) {
    const list = [...(files || [])];
    if (!list.length) return;
    const bad = list.filter((f) => !isImage(f));
    const good = list.filter(isImage);
    if (!good.length) {
      setStatus(statusEl, `Not an image: ${bad[0].name}. Drop a PNG, JPG, GIF, or WebP.`, 'err');
      return;
    }
    queue.forEach((q) => URL.revokeObjectURL(q.url));
    const kept = good.slice(0, slots.RING_MAX);
    queue = kept.map((file) => ({ file, url: URL.createObjectURL(file) }));
    currentFile = queue[0].file;
    nameEl.textContent = currentFile.name;
    const notes = [];
    if (bad.length) notes.push(`Skipped ${bad.length} file${bad.length === 1 ? '' : 's'} that aren't images.`);
    if (good.length > kept.length) notes.push(`The picture page holds ${slots.RING_MAX}, so only the first ${slots.RING_MAX} are kept.`);
    setStatus(statusEl, notes.join(' '), notes.length ? 'err' : '');
    renderQueue();
    updateSendLabel();
    refreshPreview();
  }
  const loadFile = (file) => loadFiles(file ? [file] : []);

  fileInput.addEventListener('change', (e) => { loadFiles(e.target.files); e.target.value = ''; });

  // Recents "Load into tab": set the destination to match the cached area, then load the source
  // File so the editor's controls apply on the next preview/send.
  tabLoaders.picture = (file, dest) => {
    const val = dest === 'main' ? 'main' : 'page';
    const r = document.querySelector(`input[name="picDest"][value="${val}"]`);
    if (r && !r.checked) { r.checked = true; applyDest(); }
    loadFile(file);
  };

  // drag + drop
  ['dragenter', 'dragover'].forEach((ev) =>
    drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('dragover'); }));
  ['dragleave', 'drop'].forEach((ev) =>
    drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('dragover'); }));
  drop.addEventListener('drop', (e) => loadFiles(e.dataTransfer?.files));

  // live controls
  ['brightness', 'contrast', 'saturation'].forEach((k) => {
    controls[k].addEventListener('input', () => {
      outs[k].textContent = controls[k].value + '%';
      schedulePreview();
    });
  });
  controls.fit.addEventListener('change', schedulePreview);
  controls.gray.addEventListener('change', schedulePreview);
  controls.dither.addEventListener('change', schedulePreview);

  // send & show
  const wrap = $('#imageProgressWrap');
  const bar = $('#imageProgress');

  // Render and send one picture. Returns true when the keyboard confirmed it.
  async function sendOne(file, dest, label, onProg) {
    let frame;
    try {
      // main page = 96x64 mode-2 (the surface that displays); picture page = 96x160 slot.
      frame = dest === 'main'
        ? await image.imageToMainPageFrame(file, readOpts())
        : await image.imageToFrame(file, readOpts());
    } catch (err) {
      setStatus(statusEl, `Render failed for ${file.name}: ` + ((err && err.message) || err), 'err');
      return false;
    }
    let packets;
    try {
      packets = dest === 'main' ? proto.buildMainPageImage(frame) : proto.buildImageTransfer(frame);
    } catch (err) {
      setStatus(statusEl, 'Build failed: ' + ((err && err.message) || err), 'err');
      return false;
    }
    // Main-page still = a 1-frame mode-2 GIF, so a previously-stored multi-frame GIF can tail under it.
    // Wipe it first (same fix as the GIF tab). Best-effort: silence + ignore so a clear failure can't block.
    if (dest === 'main') {
      setStatus(statusEl, 'Clearing the old GIF…');
      await guardedSend('Clear GIF (pre-upload)', null, proto.buildClearGif(), { gap: 2 });
    }
    setStatus(statusEl, label);
    // picture page = ACK-gated (blasting drops bytes); main page = plain send. (No pre-switch to home —
    // writing the picture buffer while parked on home doesn't land, leaving the old frame on screen.)
    const ok = dest === 'main'
      ? await sendGifWithProgress('Picture → main page', statusEl, packets, onProg)
      : await sendAckGatedWithProgress('Picture → picture page', statusEl, packets, onProg);
    if (!ok) return false;
    // Remember what Studio just pushed (client-side slot cache).
    const area = dest === 'main' ? 'main' : 'picture';
    const [tw, th] = dest === 'main' ? [proto.MP_W, proto.MP_H] : [proto.WIDTH, proto.HEIGHT];
    const thumbBlob = await thumbFromFrame(frame, tw, th);
    await capturePush({
      area, name: file.name || 'Picture', kind: 'image',
      sourceBlob: file, settings: { ...readOpts(), dest }, thumbBlob,
    });
    if (dest !== 'main') await ringChange({ type: 'add', item: { name: file.name || 'Picture', thumbBlob, pushedAt: Date.now() } });
    return true;
  }

  let sending = false;
  sendBtn.addEventListener('click', async () => {
    if (!currentFile) { setStatus(statusEl, 'Pick an image first.', 'err'); return; }
    if (sending) return;
    nowPlayingCtl.stop(); weatherCtl.stop(); // a manual push takes the screen from the live watchers
    const dest = readDest();
    const files = dest === 'main' ? [currentFile] : queue.map((q) => q.file);
    if (!files.length) files.push(currentFile);
    const n = files.length;
    sending = true;
    sendBtn.disabled = true;
    wrap.hidden = false;
    bar.style.width = '0%';
    let sent = 0;
    try {
      for (let i = 0; i < n; i++) {
        const label = n > 1 ? `Sending picture ${i + 1} of ${n}…` : 'Sending…';
        const ok = await sendOne(files[i], dest, label, (f) => { bar.style.width = Math.round(((i + f) / n) * 100) + '%'; });
        if (!ok) break;
        sent++;
        if (i < n - 1) await sleep(200); // let the screen store each picture
      }
      if (!sent) return;
      if (dest === 'main') {
        setNowShowing('clock'); // main page = clock + your image
        setStatus(statusEl, 'Sent. It shows beside the clock.', 'ok');
        return;
      }
      const shown = await guardedSend('View → Picture', statusEl, proto.buildView(proto.VIEW.PICTURE), { gap: 1 });
      if (shown) setNowShowing('picture');
      if (sent < n) setStatus(statusEl, `Sent ${sent} of ${n} pictures; the rest didn't go through.`, 'err');
      else setStatus(statusEl, n > 1 ? `Sent ${n} pictures to the picture page. Use Next to step through them.` : 'Sent to the picture page.', 'ok');
    } finally {
      sending = false;
      sendBtn.disabled = !connected;
      setTimeout(() => { wrap.hidden = true; }, 800);
    }
  });
}

// ---- gif --------------------------------------------------------------------
function setupGifTab() {
  const statusEl = $('#gifStatus');
  const fileInput = $('#gifFile');
  const nameEl = $('#gifName');
  const countEl = $('#gifCount');
  const fps = $('#gifFps');
  const fpsOut = $('#gifFpsOut');
  const fitEl = $('#gifFit');
  const sampleEl = $('#gifSample');
  const previewCanvas = $('#gifPreview');
  const pctx = previewCanvas.getContext('2d');
  const destNote = $('#gifDestNote');
  let currentFile = null;
  let currentFrames = null;   // cached RGB565 frames at the current destination's resolution
  let previewImages = null;   // ImageData[] for the preview canvas
  let playTimer = null;
  let playIdx = 0;
  let loadToken = 0;          // guards against out-of-order decodes on rapid re-select / dest change

  const readDest = () => document.querySelector('input[name="gifDest"]:checked')?.value || 'main';
  // Destination drives decode resolution, frame cap, and preview box size.
  const dims = () => {
    const dst = readDest();
    if (dst === 'main') return { w: proto.MP_W, h: proto.MP_H, max: proto.MP_MAX_FRAMES, disp: [288, 192] };
    if (dst === 'startup') return { w: proto.SA_W, h: proto.SA_H, max: proto.SA_MAX_FRAMES, disp: [144, 240] }; // 96x160, cap 64
    return { w: proto.GP_W, h: proto.GP_H, max: proto.GP_MAX_FRAMES, disp: [144, 240] }; // gif page: 96x160
  };

  function stopPreview() {
    if (playTimer) { clearInterval(playTimer); playTimer = null; }
  }
  // reset=true restarts from frame 0 (new file); reset=false keeps position (re-timing / tab return).
  function startPreview(reset = true) {
    stopPreview();
    if (!previewImages || !previewImages.length) return;
    if (reset || playIdx >= previewImages.length) playIdx = 0;
    const step = () => {
      pctx.putImageData(previewImages[playIdx % previewImages.length], 0, 0);
      playIdx++;
    };
    step(); // paint current frame immediately
    if (previewImages.length > 1) {
      playTimer = setInterval(step, Math.max(16, Math.round(1000 / (+fps.value || 1))));
    }
  }
  gifPreviewCtl.start = () => startPreview(false);
  gifPreviewCtl.stop = stopPreview;

  // Frame count line; for an evenly sampled GIF it also suggests the speed that keeps its pace.
  function showFrameCount() {
    if (!currentFrames) return;
    const total = currentFrames.frameCount ?? currentFrames.length;
    if (currentFrames.sampled) {
      // Every kept frame stands for `stride` original ones, so the same speed would play it faster.
      const slower = Math.max(1, Math.round(+fps.value / currentFrames.stride));
      countEl.textContent = `${total} frames → keeping ${currentFrames.length}, spread over the whole animation. ` +
        `It plays ${currentFrames.stride.toFixed(1)}× faster at the same speed; for the same pace use about ${slower} fps instead of ${fps.value}.`;
    } else {
      const max = dims().max;
      const cap = total > max ? ` (keeping the first ${max})` : '';
      countEl.textContent = `${total} frame${total === 1 ? '' : 's'}${cap}`;
    }
  }

  // Decode the current file at the current destination's resolution and (re)build the preview.
  async function decodeAndPreview() {
    if (!currentFile) return;
    const token = ++loadToken;
    const d = dims();
    countEl.textContent = 'Decoding…';
    stopPreview();
    currentFrames = null;
    previewImages = null;
    try {
      const frames = await gif.gifToFrames(currentFile, { maxFrames: d.max, width: d.w, height: d.h, fit: fitEl.value, sample: sampleEl.value });
      if (token !== loadToken) return; // superseded by a newer decode
      currentFrames = frames;
      previewImages = frames.map((f) => new ImageData(image.frameToRGBA(f), d.w, d.h));
      previewCanvas.width = d.w; previewCanvas.height = d.h;
      previewCanvas.style.width = d.disp[0] + 'px'; previewCanvas.style.height = d.disp[1] + 'px';
      showFrameCount();
      startPreview(true);
    } catch (err) {
      if (token !== loadToken) return;
      countEl.textContent = 'Could not read frames: ' + ((err && err.message) || err);
    }
  }

  function applyDest() {
    const dst = readDest();
    destNote.textContent = dst === 'main'
      ? 'Plays beside the clock on the home screen (96×64, up to 42 frames).'
      : dst === 'startup'
      ? 'Plays once when the keyboard powers on (96×160, up to 64 frames).'
      : 'Fills the GIF view (96×160, up to 160 frames).';
    if (currentFile) decodeAndPreview(); // re-decode at the new resolution
  }
  $$('input[name="gifDest"]').forEach((r) => r.addEventListener('change', applyDest));
  persistRadio('gifDest', 'gifDest'); // restore the chosen destination (applyDest below reflects it)
  applyDest(); // initial note

  // Remember GIF editor settings across reloads (UI only; no auto-send, no decode on restore since
  // no file is loaded yet). fps re-syncs its <output> via onRestore so it isn't stale.
  persist(fps, 'gifFps', (el) => { fpsOut.textContent = el.value; });
  persist(fitEl, 'gifFit');
  persist(sampleEl, 'gifSample');
  sampleEl.addEventListener('change', () => { if (currentFile) decodeAndPreview(); });

  fps.addEventListener('input', () => {
    fpsOut.textContent = fps.value;
    if (previewImages && previewImages.length > 1) startPreview(false); // re-time, keep position
    if (currentFrames && currentFrames.sampled) showFrameCount();
  });

  // Changing the fit re-frames the source, so re-decode at the current resolution.
  fitEl.addEventListener('change', () => { if (currentFile) decodeAndPreview(); });

  function loadGifFile(file) {
    if (!file) return;
    currentFile = file;
    nameEl.textContent = file.name;
    decodeAndPreview();
  }
  fileInput.addEventListener('change', (e) => loadGifFile(e.target.files[0]));

  // drag + drop (mirrors the Picture tab)
  const drop = $('#gifDrop');
  ['dragenter', 'dragover'].forEach((ev) =>
    drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('dragover'); }));
  ['dragleave', 'drop'].forEach((ev) =>
    drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('dragover'); }));
  drop.addEventListener('drop', (e) => { const f = e.dataTransfer?.files?.[0]; if (f) loadGifFile(f); });

  // Recents "Load into tab": set the destination to match the cached area, then decode the source.
  tabLoaders.gif = (file, dest) => {
    const r = dest && document.querySelector(`input[name="gifDest"][value="${dest}"]`);
    if (r && !r.checked) r.checked = true;
    currentFile = file;
    nameEl.textContent = file.name;
    applyDest(); // re-notes + re-decodes at the (possibly new) destination resolution
  };

  const wrap = $('#gifProgressWrap');
  const bar = $('#gifProgress');
  $('#gifSend').addEventListener('click', async () => {
    if (!currentFile) { setStatus(statusEl, 'Pick a GIF first.', 'err'); return; }
    nowPlayingCtl.stop(); weatherCtl.stop(); // a manual push takes the screen from the live watchers
    const dest = readDest();
    const d = dims();
    let frames = currentFrames;
    if (!frames) {
      setStatus(statusEl, 'Decoding GIF…');
      try {
        frames = await gif.gifToFrames(currentFile, { maxFrames: d.max, width: d.w, height: d.h, fit: fitEl.value, sample: sampleEl.value });
      } catch (err) {
        setStatus(statusEl, 'Decode failed: ' + ((err && err.message) || err), 'err');
        return;
      }
    }
    let packets;
    try {
      packets = dest === 'main' ? proto.buildMainPageGif(frames, +fps.value)
              : dest === 'startup' ? proto.buildStartupAnimation(frames, +fps.value)
              : proto.buildGifPage(frames, +fps.value);
    } catch (err) {
      setStatus(statusEl, 'Build failed: ' + ((err && err.message) || err), 'err');
      return;
    }
    const total = frames.frameCount ?? frames.length; // original count; frames.length is already capped
    const kept = frames.length;
    wrap.hidden = false;
    bar.style.width = '0%';
    // Wipe the previously-stored GIF FIRST so a new, shorter GIF can't leave stale frames tailing
    // (buildClearGif is only otherwise wired to the manual "Clear GIF" button). Best-effort: a clear
    // failure shouldn't block the upload, so its status is silenced and its result ignored.
    setStatus(statusEl, 'Clearing the old GIF…');
    await guardedSend('Clear GIF (pre-upload)', null, proto.buildClearGif(), { gap: 2 });
    setStatus(statusEl, `Sending ${packets.length} packets (${kept} frame${kept === 1 ? '' : 's'} @ ${fps.value} fps) — paced, takes a few seconds…`);
    try {
      const label = dest === 'main' ? 'GIF → main page' : dest === 'startup' ? 'GIF → startup animation' : 'GIF → gif page';
      const ok = await sendGifWithProgress(label, statusEl, packets, (f) => {
        bar.style.width = Math.round(f * 100) + '%';
      });
      if (ok) {
        const capNote = total > kept ? ` (kept the first ${kept} of ${total})` : '';
        if (dest === 'main') {
          setNowShowing('clock'); // main page = clock + your GIF
          setStatus(statusEl, `Saved GIF to the main page${capNote} — it should be playing now.`, 'ok');
        } else if (dest === 'startup') {
          setStatus(statusEl, `Saved startup animation${capNote} — it'll play next time the keyboard powers on.`, 'ok');
        } else {
          setStatus(statusEl, 'Switching to GIF page…');
          const shown = await guardedSend('View → GIF', statusEl, proto.buildView(proto.VIEW.GIF), { gap: 1 });
          if (shown) setNowShowing('gif');
          setStatus(statusEl, `Sent GIF to the gif page${capNote} (may not display on your firmware).`, 'ok');
        }
        // Remember what Studio just pushed (client-side slot cache).
        const area = dest === 'main' ? 'main' : dest === 'startup' ? 'startup' : 'gif';
        const thumbBlob = await thumbFromFrame(frames[0], d.w, d.h);
        await capturePush({
          area, name: currentFile.name || 'GIF', kind: 'gif',
          sourceBlob: currentFile, settings: { fit: fitEl.value, sample: sampleEl.value, fps: +fps.value, dest },
          thumbBlob, frameCount: kept, fps: +fps.value,
        });
      }
    } finally {
      setTimeout(() => { wrap.hidden = true; }, 800);
    }
  });
}

// ---- slideshow --------------------------------------------------------------
// Uploads up to 16 stills to the device's picture slots (they accumulate), then
// host-drives an auto-cycle: a timer fires buildView(PICTURE) ("next picture") at
// the chosen interval. Clear the slots first so the slideshow is exactly the picks.
class SlideshowTab {
  constructor() {
    this.MAX = 16;
    this.statusEl = $('#slideStatus');
    this.strip = $('#slideStrip');
    this.counter = $('#slideCounter');
    this.fileInput = $('#slideFile');
    this.drop = $('#slideDrop');
    this.readout = $('#slideCurrent');
    this.brightnessOut = $('#slideBrightnessOut');
    this.intervalEl = $('#slideInterval');
    this.intervalOut = $('#slideIntervalOut');
    this.playBtn = $('#slidePlay');
    this.wrap = $('#slideProgressWrap');
    this.bar = $('#slideProgress');
    this.preview = $('#slidePreview');
    this.previewEmpty = $('#slidePreviewEmpty');
    this.sendBtn = $('#slideSend');
    this.nextBtn = $('#slideNext');

    this.controls = {
      fit: $('#slideFit'),
      brightness: $('#slideBrightness'),
      gray: $('#slideGray'),
    };

    this.slides = [];       // [{ file, url }] — url is a 96x160 device-accurate thumbnail
    this.cycleTimer = null; // setInterval handle; non-null == playing
    this.currentIdx = 0;    // which slide the device is showing (readout only)
    this.renderToken = 0;   // guards debounced thumbnail re-renders against races
    this.rerenderTimer = null;
    this.sending = false;
  }

  setup() {
    // Remember slideshow editor settings across reloads (UI only; never auto-sends). The brightness +
    // interval sliders re-sync their <output> via onRestore so the readout matches the restored value.
    persist(this.controls.fit, 'slideFit');
    persist(this.controls.brightness, 'slideBrightness', (el) => { this.brightnessOut.textContent = el.value + '%'; });
    persist(this.controls.gray, 'slideGray');
    persist(this.intervalEl, 'slideInterval', (el) => { this.intervalOut.textContent = el.value + 's'; });

    slideshowCtl.stop = this.stopCycle.bind(this);

    this.controls.fit.addEventListener('change', this.scheduleRerender.bind(this));
    this.controls.gray.addEventListener('change', this.scheduleRerender.bind(this));
    this.controls.brightness.addEventListener('input', () => {
      this.brightnessOut.textContent = this.controls.brightness.value + '%';
      this.scheduleRerender();
    });
    this.intervalEl.addEventListener('input', () => {
      this.intervalOut.textContent = this.intervalEl.value + 's';
      if (this.isPlaying()) this.startCycle(); // re-time in place
    });

    this.fileInput.addEventListener('change', (e) => { this.addFiles(e.target.files); this.fileInput.value = ''; });

    ['dragenter', 'dragover'].forEach((ev) =>
      this.drop.addEventListener(ev, (e) => { e.preventDefault(); this.drop.classList.add('dragover'); }));
    ['dragleave', 'drop'].forEach((ev) =>
      this.drop.addEventListener(ev, (e) => { e.preventDefault(); this.drop.classList.remove('dragover'); }));
    this.drop.addEventListener('drop', (e) => {
      if (e.dataTransfer?.files?.length) this.addFiles(e.dataTransfer.files);
    });

    this.sendBtn.addEventListener('click', this.onSendClick.bind(this));

    this.playBtn.addEventListener('click', () => {
      if (this.isPlaying()) {
        this.stopCycle();
        setStatus(this.statusEl, 'Paused.');
      } else {
        if (!this.slides.length) { setStatus(this.statusEl, 'Add slides first.', 'err'); return; }
        this.startCycle();
        setStatus(this.statusEl, connected ? 'Playing.' : 'Previewing — connect to drive the LCD.', 'ok');
      }
    });

    this.nextBtn.addEventListener('click', async () => {
      if (!this.slides.length) return;
      nowPlayingCtl.stop(); weatherCtl.stop(); // stepping the slideshow takes the screen from the live watchers
      this.currentIdx = (this.currentIdx + 1) % this.slides.length;
      this.updateCurrent();
      await guardedSend('Slideshow → next', this.statusEl, proto.buildView(proto.VIEW.PICTURE), { gap: 1 });
    });

    // initial read-outs
    this.brightnessOut.textContent = this.controls.brightness.value + '%';
    this.intervalOut.textContent = this.intervalEl.value + 's';
    this.updateCounter();
    this.updateCurrent();
    this.refreshPlay();
  }

  // Slideshow only uses fit / brightness / grayscale (percent -> factor for brightness).
  readOpts() {
    return {
      fit: this.controls.fit.value,
      brightness: +this.controls.brightness.value / 100,
      grayscale: this.controls.gray.checked,
    };
  }

  isPlaying() { return this.cycleTimer !== null; }

  updateCounter() { this.counter.textContent = `${this.slides.length}/${this.MAX}`; }

  // The preview mirrors the current slide — the same index the device is on while playing,
  // so Play steps them in lockstep. brightness/gray/fit already bake into slide.url.
  updatePreview() {
    if (!this.slides.length) { this.preview.hidden = true; this.preview.removeAttribute('src'); this.previewEmpty.hidden = false; return; }
    this.previewEmpty.hidden = true;
    this.preview.src = this.slides[this.currentIdx % this.slides.length].url;
    this.preview.hidden = false;
  }

  updateCurrent() {
    this.readout.textContent = this.slides.length
      ? `Slide ${(this.currentIdx % this.slides.length) + 1} of ${this.slides.length}`
      : 'No slides';
    this.updatePreview();
  }

  // Play runs the local preview even offline; the device send only happens when connected.
  refreshPlay() { this.playBtn.disabled = this.sending || !this.slides.length; }

  stopCycle() {
    if (this.cycleTimer) { clearInterval(this.cycleTimer); this.cycleTimer = null; }
    this.playBtn.textContent = 'Play';
  }

  // The device keeps cycling the pictures uploaded at the last Send; editing the strip
  // (remove/reorder) doesn't reach the device until the next Send. So pause the cycle on any
  // edit and tell the user to re-Send — otherwise the "Slide X of N" readout lies.
  onStripEdit() {
    if (this.isPlaying()) { this.stopCycle(); setStatus(this.statusEl, 'Edited — press Send to apply the new order.'); }
  }

  startCycle() {
    this.stopCycle();
    if (!this.slides.length) return;
    this.playBtn.textContent = 'Pause';
    const period = Math.max(1, +this.intervalEl.value || 1) * 1000;
    this.cycleTimer = setInterval(async () => {
      // Stop if the tab's hidden. Advance the preview regardless of connection;
      // only push to the device when connected (keeps the preview alive offline).
      if (!slideshowVisible()) { this.stopCycle(); return; }
      this.currentIdx = (this.currentIdx + 1) % this.slides.length;
      this.updateCurrent();
      if (connected) await guardedSend('Slideshow → next', this.statusEl, proto.buildView(proto.VIEW.PICTURE));
    }, period);
  }

  // Rebuild the whole strip from `this.slides`. Each thumb: image, index, remove (×),
  // and ◀/▶ reorder that swap with the neighbour.
  renderStrip() {
    this.strip.innerHTML = '';
    this.slides.forEach((slide, i) => {
      const thumb = document.createElement('div');
      thumb.className = 'slide-thumb';

      const img = document.createElement('img');
      img.src = slide.url;
      img.alt = `Slide ${i + 1}`;
      img.title = 'Preview this slide';
      img.style.cursor = 'pointer';
      // Click a thumb to jump the preview (and the play position) to it.
      img.addEventListener('click', () => { this.currentIdx = i; this.updateCurrent(); });
      thumb.appendChild(img);

      const idx = document.createElement('span');
      idx.className = 'slide-idx';
      idx.textContent = String(i + 1);
      thumb.appendChild(idx);

      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'slide-remove';
      rm.textContent = '×';
      rm.title = 'Remove';
      rm.setAttribute('aria-label', `Remove image ${i + 1}`); // accessible name — the "×" glyph isn't one
      rm.addEventListener('click', () => {
        this.onStripEdit();
        this.slides.splice(i, 1);
        if (i < this.currentIdx || this.currentIdx >= this.slides.length) this.currentIdx = Math.max(0, Math.min(this.currentIdx - (i < this.currentIdx ? 1 : 0), this.slides.length - 1));
        if (!this.slides.length) this.stopCycle();
        this.renderStrip();
      });
      thumb.appendChild(rm);

      const nav = document.createElement('div');
      nav.className = 'slide-reorder';
      const left = document.createElement('button');
      left.type = 'button';
      left.className = 'slide-move';
      left.textContent = '◀';
      left.title = 'Move left';
      left.disabled = i === 0;
      left.addEventListener('click', () => {
        if (i === 0) return;
        this.onStripEdit();
        [this.slides[i - 1], this.slides[i]] = [this.slides[i], this.slides[i - 1]];
        this.renderStrip();
      });
      const right = document.createElement('button');
      right.type = 'button';
      right.className = 'slide-move';
      right.textContent = '▶';
      right.title = 'Move right';
      right.disabled = i === this.slides.length - 1;
      right.addEventListener('click', () => {
        if (i === this.slides.length - 1) return;
        this.onStripEdit();
        [this.slides[i + 1], this.slides[i]] = [this.slides[i], this.slides[i + 1]];
        this.renderStrip();
      });
      nav.append(left, right);
      thumb.appendChild(nav);

      this.strip.appendChild(thumb);
    });
    this.updateCounter();
    this.updateCurrent();
    this.refreshPlay();
  }

  async addFiles(fileList) {
    const files = Array.from(fileList).filter((f) => f.type.startsWith('image/'));
    if (!files.length) { setStatus(this.statusEl, 'No image files found — pick PNG/JPG/GIF images.', 'err'); return; }
    const opts = this.readOpts();
    let added = 0;
    let skipped = 0;
    for (const file of files) {
      if (this.slides.length >= this.MAX) { skipped++; continue; }
      try {
        const url = await image.previewDataURL(file, opts);
        this.slides.push({ file, url });
        added++;
      } catch (err) {
        setStatus(this.statusEl, 'Could not read ' + file.name + ': ' + ((err && err.message) || err), 'err');
      }
    }
    this.renderStrip();
    if (skipped > 0) setStatus(this.statusEl, `Added ${added}. Slot limit is ${this.MAX}; skipped ${skipped}.`, 'err');
    else if (added) setStatus(this.statusEl, `Added ${added} slide${added === 1 ? '' : 's'}.`);
  }

  // Re-render every thumbnail when the global opts change (debounced).
  async rerenderThumbs() {
    const token = ++this.renderToken;
    const opts = this.readOpts();
    for (const slide of this.slides) {
      try {
        const url = await image.previewDataURL(slide.file, opts);
        if (token !== this.renderToken) return; // superseded
        slide.url = url;
      } catch { /* keep the old thumbnail */ }
    }
    if (token !== this.renderToken) return;
    this.renderStrip();
  }

  scheduleRerender() {
    clearTimeout(this.rerenderTimer);
    this.rerenderTimer = setTimeout(this.rerenderThumbs.bind(this), 150);
  }

  setBusy(busy) {
    this.sending = busy;
    this.sendBtn.disabled = this.nextBtn.disabled = busy || !connected;
    this.refreshPlay();
  }

  // Send slideshow: clear slots -> upload each still with ACK flow control -> show picture 1 -> start the auto-cycle. Guarded against re-entry so a
  // second Send (or Play mid-upload) can't interleave writes to the write-only device.
  async onSendClick() {
    if (this.sending) return;
    if (!this.slides.length) { setStatus(this.statusEl, 'Add at least one image first.', 'err'); return; }
    nowPlayingCtl.stop(); weatherCtl.stop(); // the slideshow takes the screen from the live watchers
    if (!connected) { setStatus(this.statusEl, 'Connect first.', 'err'); return; }
    this.stopCycle();
    this.setBusy(true);
    this.wrap.hidden = false;
    this.bar.style.width = '0%';
    const opts = this.readOpts();
    const n = this.slides.length;
    const ringItems = [];
    try {
      setStatus(this.statusEl, 'Clearing picture slots…');
      if (!(await guardedSend('Clear pictures', this.statusEl, proto.buildClearPicture(), { gap: 2 }))) return;
      await ringChange({ type: 'clear' });
      for (let i = 0; i < n; i++) {
        setStatus(this.statusEl, `Uploading slide ${i + 1} of ${n}…`);
        let frame;
        try { frame = await image.imageToFrame(this.slides[i].file, opts); }
        catch (err) { setStatus(this.statusEl, `Render failed on slide ${i + 1}: ` + ((err && err.message) || err), 'err'); return; }
        let packets;
        try { packets = proto.buildImageTransfer(frame); }
        catch (err) { setStatus(this.statusEl, `Build failed on slide ${i + 1}: ` + ((err && err.message) || err), 'err'); return; }
        // Accumulate progress across all slides: slide i contributes [i/n, (i+1)/n).
        const ok = await sendAckGatedWithProgress(`Slideshow slide ${i + 1}/${n}`, this.statusEl, packets, (f) => {
          this.bar.style.width = Math.round(((i + f) / n) * 100) + '%';
        }, { gap: 0 });
        if (!ok) return;
        ringItems.push({ name: this.slides[i].file.name || `Slide ${i + 1}`, thumbBlob: await thumbFromFrame(frame, proto.WIDTH, proto.HEIGHT), pushedAt: Date.now() });
        if (i < n - 1) await sleep(200); // let the device commit each picture
      }
      setStatus(this.statusEl, 'Showing slideshow…');
      this.currentIdx = 0;
      this.updateCurrent();
      if (!await guardedSend('Slideshow → show', this.statusEl, proto.buildView(proto.VIEW.PICTURE), { gap: 1 })) return;
      setNowShowing('picture');
      this.setBusy(false); // re-enable before starting the cycle
      this.startCycle();
      setStatus(this.statusEl, `Slideshow running — ${n} slide${n === 1 ? '' : 's'}, ${this.intervalEl.value}s each.`, 'ok');
      // Remember what Studio just pushed (client-side slot cache). Keeps the whole file list so
      // Re-push can replay the ring; the thumbnail is slide 1.
      const thumbBlob = await slots.thumbFromSource(this.slides[0].url).catch(() => null);
      await capturePush({
        area: 'picture', name: `Slideshow · ${n} slide${n === 1 ? '' : 's'}`, kind: 'slideshow',
        sources: this.slides.map((s) => s.file), settings: { ...opts, interval: +this.intervalEl.value },
        thumbBlob, frameCount: n,
      });
      await ringChange({ type: 'replace', items: ringItems });
    } finally {
      if (ringItems.length && ringItems.length < n) ringChange({ type: 'replace', items: ringItems });
      this.setBusy(false);
      setTimeout(() => { this.wrap.hidden = true; }, 800);
    }
  }
}

function setupSlideshowTab() {
  const tab = new SlideshowTab();
  tab.setup();
}


// ---- now playing (Spotify -> live card on the LCD, over WebHID) --------------
// Ports host/nowplaying-run.mjs into the app: PKCE auth in the browser, a 5s poll of Spotify's
// currently-playing, and — when the track or play/pause changes — render the 96x160 card
// (nowplaying/card.js) and push it via the same ACK-gated picture path the Picture tab uses.
// The proven display path is buildImageTransfer() ALONE: its PK_ADD_PIC setup commits AND shows the
// frame. We do NOT send buildView(PICTURE) after — that's PK_TOGGLE_PIC, which advances to the next
// slot and flips past the card (host/device.js sendFrame learned this on-device).
class NowPlayingTab {
  constructor() {
    this.POLL_MS = 5000;
    this.PROGRESS_REFRESH_MS = 15000;
    this.PAUSE_HOME_MS = 5 * 60 * 1000;
    this.ART_CACHE_MAX = 50;

    this.connectBtn = $('#npConnectSpotify');
    this.forgetBtn = $('#npForgetSpotify');
    this.authStatus = $('#npAuthStatus');
    this.redirectEl = $('#npRedirectUri');
    this.statusEl = $('#npStatus');
    this.artThumb = $('#npArtThumb');
    this.titleEl = $('#npTrackTitle');
    this.artistEl = $('#npTrackArtist');
    this.progWrap = $('#npProgressWrap');
    this.progBar = $('#npProgress');

    this.tokenState = { accessToken: null, expiresAt: 0 };
    this.npToken = 0;
    this.npTimer = null;
    this.npRunning = false;
    this.sending = false;
    this.lastKey = null;
    this.lastSentAt = 0;
    this.pausedSince = null;
    this.artCache = new Map();
  }

  setup() {
    if (!this.connectBtn) return;

    this.REDIRECT_URI = spotify.redirectUri();
    this.redirectEl.textContent = this.REDIRECT_URI;
    console.log('[nowplaying] Spotify redirect URI to register:', this.REDIRECT_URI);

    this.connectBtn.addEventListener('click', this.beginAuth.bind(this));
    this.forgetBtn.addEventListener('click', () => {
      this.stopNP();
      spotify.clearRefreshToken();
      this.tokenState = { accessToken: null, expiresAt: 0 };
      this.reflectAuth();
      setStatus(this.statusEl, '');
    });

    nowPlayingCtl.stop = this.stopNP.bind(this);
    nowPlayingCtl.sync = this.syncNP.bind(this);
    nowPlayingCtl.start = this.startNP.bind(this);

    this.completeAuthFromRedirect().finally(() => this.reflectAuth());
    this.reflectAuth();
  }

  spotifyConnected() {
    return !!spotify.loadRefreshToken();
  }

  cacheArt(id, v) {
    this.artCache.set(id, v);
    if (this.artCache.size > this.ART_CACHE_MAX) this.artCache.delete(this.artCache.keys().next().value);
  }

  async accessToken() {
    if (!spotify.needsRefresh(this.tokenState, Date.now())) return this.tokenState.accessToken;
    const refreshToken = spotify.loadRefreshToken();
    if (!refreshToken) throw new Error('Not connected to Spotify — click Connect Spotify.');
    const t = await spotify.refreshAccessToken({ clientId: spotify.CLIENT_ID, refreshToken });
    this.tokenState = { accessToken: t.accessToken, expiresAt: Date.now() + (t.expiresInSec || 3600) * 1000 };
    if (t.refreshToken && t.refreshToken !== refreshToken) spotify.saveRefreshToken(t.refreshToken);
    return this.tokenState.accessToken;
  }

  async currentTrack() {
    let tok = await this.accessToken();
    try { return await spotify.getNowPlaying(tok); }
    catch (e) {
      if (e && e.status === 401) {
        this.tokenState = { accessToken: null, expiresAt: 0 };
        tok = await this.accessToken();
        return await spotify.getNowPlaying(tok);
      }
      throw e;
    }
  }

  showTrack(np) {
    if (np && np.title) {
      this.titleEl.textContent = np.title;
      this.artistEl.textContent = (np.isPlaying ? '' : '(paused) ') + (np.artist || '');
      if (np.artUrl && this.artThumb.src !== np.artUrl) this.artThumb.src = np.artUrl;
      this.artThumb.hidden = !np.artUrl;
    } else {
      this.titleEl.textContent = '—';
      this.artistEl.textContent = 'Nothing playing';
      this.artThumb.removeAttribute('src');
      this.artThumb.hidden = true;
    }
  }

  reflectAuth() {
    const authed = this.spotifyConnected();
    this.connectBtn.textContent = authed ? 'Reconnect Spotify' : 'Connect Spotify';
    this.forgetBtn.hidden = !authed;
    if (authed && this.authStatus.dataset.state !== 'busy') setStatus(this.authStatus, 'Connected to Spotify.', 'ok');
    else if (!authed) setStatus(this.authStatus, 'Not connected to Spotify.');
    this.syncNP();
  }

  async beginAuth() {
    try {
      const verifier = spotify.generateCodeVerifier();
      const challenge = await spotify.codeChallenge(verifier);
      const state = spotify.generateCodeVerifier().slice(0, 16);
      spotify.savePendingAuth(verifier, state);
      const url = spotify.buildAuthUrl({
        clientId: spotify.CLIENT_ID, redirectUri: this.REDIRECT_URI, codeChallenge: challenge, state,
      });
      setStatus(this.authStatus, 'Redirecting to Spotify…');
      window.location.assign(url);
    } catch (e) {
      setStatus(this.authStatus, 'Auth failed: ' + ((e && e.message) || e), 'err');
    }
  }

  async completeAuthFromRedirect() {
    const params = new URLSearchParams(window.location.search);
    const code = params.get('code');
    const err = params.get('error');
    if (!code && !err) return;
    const { verifier, state: savedState } = spotify.loadPendingAuth();
    const returnedState = params.get('state');
    const cleanUrl = window.location.origin + window.location.pathname;
    window.history.replaceState({}, '', cleanUrl);
    if (err) { setStatus(this.authStatus, 'Spotify denied access: ' + err, 'err'); spotify.clearPendingAuth(); return; }
    if (!verifier || (savedState && returnedState && savedState !== returnedState)) {
      setStatus(this.authStatus, 'Auth state mismatch — try Connect Spotify again.', 'err');
      spotify.clearPendingAuth();
      return;
    }
    this.authStatus.dataset.state = 'busy';
    setStatus(this.authStatus, 'Finishing Spotify sign-in…');
    try {
      const tok = await spotify.exchangeCodeForToken({
        clientId: spotify.CLIENT_ID, code, redirectUri: this.REDIRECT_URI, codeVerifier: verifier,
      });
      spotify.saveRefreshToken(tok.refreshToken);
      if (tok.accessToken) this.tokenState = { accessToken: tok.accessToken, expiresAt: Date.now() + (tok.expiresInSec || 3600) * 1000 };
    } catch (e) {
      setStatus(this.authStatus, 'Token exchange failed: ' + ((e && e.message) || e), 'err');
    } finally {
      delete this.authStatus.dataset.state;
      spotify.clearPendingAuth();
      this.reflectAuth();
    }
  }

  async fallBackHome(msg) {
    setStatus(this.statusEl, msg);
    slotsLive(false);
    await guardedSend('View → Clock', this.statusEl, proto.buildView(proto.VIEW.HOMEPAGE), { gap: 1 });
    setNowShowing('clock');
    this.lastKey = 'idle';
  }

  stopNP() {
    this.npRunning = false;
    this.npToken++;
    if (this.npTimer) { clearTimeout(this.npTimer); this.npTimer = null; }
    slotsLive(false);
  }

  syncNP() {
    if (nowPlayingVisible() && connected && this.spotifyConnected()) this.startNP();
    else if (!this.npRunning && !connected) setStatus(this.statusEl, 'Connect the keyboard to show now-playing.');
    else if (!this.npRunning && !this.spotifyConnected()) setStatus(this.statusEl, 'Connect Spotify to show now-playing.');
  }

  async pushTrack(np) {
    if (this.sending) return;
    this.sending = true;
    this.progWrap.hidden = false;
    this.progBar.style.width = '0%';
    try {
      if (!this.artCache.has(np.trackId)) this.cacheArt(np.trackId, await loadArtRGB(np.artUrl));
      const artRGB = this.artCache.get(np.trackId);
      const frame = renderNowPlayingCard({
        title: np.title, artist: np.artist, artRGB,
        progress: np.progress, paused: !np.isPlaying,
        elapsedMs: np.elapsedMs, durationMs: np.durationMs,
      });
      const npCanvas = $('#npPreview');
      if (npCanvas) drawFrame(npCanvas.getContext('2d'), frame);
      let packets;
      try { packets = proto.buildImageTransfer(frame); }
      catch (e) { setStatus(this.statusEl, 'Build failed: ' + ((e && e.message) || e), 'err'); return false; }
      const onProg = (f) => { this.progBar.style.width = Math.round(f * 100) + '%'; };
      const ok = await sendAckGatedWithProgress('Now Playing → card', this.statusEl, packets, onProg);
      if (!ok) return false;
      setNowShowing('picture');
      setStatus(this.statusEl, `${np.isPlaying ? '▶' : '⏸'} ${np.title} — ${np.artist}`, 'ok');
      return true;
    } finally {
      this.sending = false;
      setTimeout(() => { this.progWrap.hidden = true; }, 600);
    }
  }

  async tick(token) {
    if (token !== this.npToken || !this.npRunning) return;
    try {
      let np = null;
      try {
        np = await this.currentTrack();
      } catch (e) {
        const msg = (e && e.message) || String(e);
        console.warn('[nowplaying] poll — Spotify error:', msg);
        setStatus(this.statusEl, 'Spotify error: ' + msg, 'err');
        if (/Not connected to Spotify/i.test(msg)) { this.stopNP(); return; }
      }
      if (token !== this.npToken || !this.npRunning) return;

      if (np && np.title) {
        this.showTrack(np);
        slotsLive(true, np);
        this.pausedSince = np.isPlaying ? null : (this.pausedSince ?? Date.now());
        const restedPaused = !np.isPlaying && Date.now() - this.pausedSince >= this.PAUSE_HOME_MS;
        const key = `${np.trackId}|${np.isPlaying ? 'r' : 'p'}`;
        const trackChanged = key !== this.lastKey;
        const progressDue = np.isPlaying && Date.now() - this.lastSentAt >= this.PROGRESS_REFRESH_MS;
        const willPush = !restedPaused && (trackChanged || progressDue) && !this.sending;
        console.log('[nowplaying] poll', np.trackId, np.isPlaying ? 'playing' : 'paused',
          willPush ? (trackChanged ? 'PUSH (changed)' : 'PUSH (progress)') : (restedPaused ? 'rested' : this.sending ? 'busy' : 'unchanged'));
        if (restedPaused && this.lastKey !== 'idle') {
          await this.fallBackHome('Paused a while — showing clock.');
        } else if (willPush) {
          try {
            if (await this.pushTrack(np)) {
              this.lastKey = key;
              this.lastSentAt = Date.now();
            }
          } catch (e) {
            console.warn('[nowplaying] push failed, retrying next poll:', (e && e.message) || e);
            setStatus(this.statusEl, 'Push failed: ' + ((e && e.message) || e), 'err');
          }
        }
      } else {
        this.showTrack(null);
        if (this.lastKey !== 'idle') await this.fallBackHome('Nothing playing — showing clock.');
      }
    } finally {
      if (token === this.npToken && this.npRunning) this.npTimer = setTimeout(() => this.tick(token), this.POLL_MS);
    }
  }

  startNP() {
    if (this.npRunning || !connected || !this.spotifyConnected()) return;
    weatherCtl.stop?.();
    stopClockSync();
    this.npRunning = true;
    const token = ++this.npToken;
    this.lastKey = null; this.lastSentAt = 0; this.pausedSince = null;
    slotsLive(true, null);
    setStatus(this.statusEl, 'Watching Spotify — play something.', 'ok');
    this.tick(token);
  }
}

function setupNowPlayingTab() {
  const tab = new NowPlayingTab();
  tab.setup();
}


// The weather tab — the second ambient-display feature, built to the same shape as now-playing.
// Self-arming: it polls Open-Meteo (no API key) every 10 min while this tab is open, renders the
// 96x160 card (weather/card.js), draws it into the in-tab preview canvas EVERY refresh (so you see
// it even without a keyboard connected), and — when connected — pushes it to the LCD via the same
// ACK-gated picture path now-playing uses. No Start/Stop button. "Set location" geocodes a place
// name to lat/lon and persists it. Weather and now-playing are mutually exclusive owners of the
// single screen: startWx stops now-playing, and now-playing's startNP stops weather.
function setupWeatherTab() {
  const WX_POLL_MS = 10 * 60 * 1000; // weather is slow (Open-Meteo updates ~every 15 min); poll every 10 min

  const placeInput = $('#wxPlace');
  const setBtn = $('#wxSetLocation');
  const resolvedEl = $('#wxResolved');
  const unitsCb = $('#wxUnits');
  const canvas = $('#wxPreview');
  const statusEl = $('#wxStatus');
  if (!setBtn || !canvas) return;

  const ctx = canvas.getContext('2d');

  // Current location record (lat/lon/label/units), persisted in localStorage; defaults to Detroit.
  let loc = weather.loadLocation();
  unitsCb.checked = loc.units === 'C';
  resolvedEl.textContent = `Showing ${loc.label}.`;
  placeInput.value = ''; // the box is for entering a NEW place; the resolved line shows the current one

  const activeTemp = (s) => (s.units === 'C' ? s.tempC : s.tempF);
  // The device-bar live readout for a weather state: "72° PARTLY CLOUDY" over the location. Reuses
  // slotsLive's {title, artist} shape so the bar/cards render it the same way they do a track.
  const weatherBarInfo = (s) => ({ title: `${activeTemp(s)}° ${s.condition}`, artist: s.label });

  const drawPreview = (frame) => drawFrame(ctx, frame);

  // Render a state into the preview and, when a keyboard is connected, push it to the LCD. lastPushKey
  // suppresses redundant device pushes — the picture ring isn't churned unless the reading changed.
  let lastPushKey = null;
  async function renderAndMaybePush(state) {
    const frame = renderWeatherCard(state);
    drawPreview(frame);                               // preview always updates, connected or not
    if (!connected) { setStatus(statusEl, 'Preview only — connect the keyboard to push to the LCD.'); return; }
    slotsLive(true, weatherBarInfo(state), 'weather'); // keep the device-bar readout in step with the reading
    const key = `${state.units}|${state.tempF}|${state.code}|${state.hiF}|${state.loF}|${state.label}`;
    if (key === lastPushKey) return;                 // unchanged reading — don't re-push
    let packets;
    try { packets = proto.buildImageTransfer(frame); }
    catch (e) { setStatus(statusEl, 'Build failed: ' + ((e && e.message) || e), 'err'); return; }
    const ok = await sendAckGatedWithProgress('Weather → card', statusEl, packets, () => {});
    if (ok) {
      lastPushKey = key;
      setNowShowing('picture');                      // the card lives on the picture page
      setStatus(statusEl, `${state.label} · ${activeTemp(state)}° ${state.condition}`, 'ok');
    }
  }

  // ---- self-arming poll loop (setTimeout chain + generation token, like now-playing / lighting FX) ----
  let wxToken = 0, wxTimer = null, wxRunning = false;

  function stopWx() {
    wxRunning = false;
    wxToken++;                                        // invalidate any in-flight loop iteration
    if (wxTimer) { clearTimeout(wxTimer); wxTimer = null; }
    slotsLive(false);                                 // hand the picture slot back to its cached thumb
  }
  weatherCtl.stop = stopWx;

  async function tick(token) {
    if (token !== wxToken || !wxRunning) return;
    try {
      let state;
      try {
        state = await weather.getWeather(loc);
      } catch (e) {
        const msg = (e && e.message) || String(e);
        console.warn('[weather] poll — fetch error:', msg);
        setStatus(statusEl, 'Weather fetch failed: ' + msg, 'err');
        state = weather.getWeatherMock({ label: loc.label, units: loc.units }); // show something, not a blank card
      }
      if (token !== wxToken || !wxRunning) return;
      await renderAndMaybePush(state);
    } finally {
      // Always re-arm while running (same fix now-playing uses so one bad fetch can't kill the loop).
      if (token === wxToken && wxRunning) wxTimer = setTimeout(() => tick(token), WX_POLL_MS);
    }
  }

  function startWx() {
    nowPlayingCtl.stop?.();                           // one screen, one owner — weather takes over from now-playing
    if (wxRunning) return;                            // self-arming: already running is a no-op
    stopClockSync();                                  // clock-sync flips the view home every 60s — can't co-own the screen
    wxRunning = true;
    lastPushKey = null;
    const token = ++wxToken;
    const seed = weather.getWeatherMock({ label: loc.label, units: loc.units });
    if (connected) slotsLive(true, weatherBarInfo(seed), 'weather'); // claim the picture slot as live (weather owner)
    // Immediate preview so the tab is never blank, even before the first fetch returns.
    drawPreview(renderWeatherCard(seed));
    setStatus(statusEl, connected ? 'Fetching weather…' : 'Preview only — connect the keyboard to push to the LCD.');
    tick(token);
  }
  weatherCtl.start = startWx;

  // Runs on every connection change (from reflectConnection). While the tab is open, restart so a
  // fresh connect pushes right away and a disconnect drops back to preview-only — without waiting out
  // the 10-min poll gap.
  function syncWx() {
    if (!weatherVisible()) return;
    stopWx();
    startWx();
  }
  weatherCtl.sync = syncWx;

  // Immediate refresh outside the poll cadence (after Set location / units change). If the tab is open
  // it's self-armed, so restart to re-fetch now; otherwise just refresh the preview for the next open.
  function refreshNow() {
    if (weatherVisible()) { stopWx(); startWx(); }
    else {
      const sample = weather.getWeatherMock({ label: loc.label, units: loc.units });
      drawPreview(renderWeatherCard(sample));
    }
  }

  // ---- location control: geocode a typed place name -> lat/lon/label, persist, refresh ----
  async function applyPlace() {
    const q = placeInput.value.trim();
    if (!q) { setStatus(statusEl, 'Type a place name first.', 'err'); return; }
    setBtn.disabled = true;
    setStatus(statusEl, `Looking up “${q}”…`);
    try {
      const hit = await weather.geocode(q);
      loc = weather.saveLocation({ lat: hit.lat, lon: hit.lon, label: hit.label, units: loc.units });
      resolvedEl.textContent = `Showing ${hit.label}${hit.detail ? ', ' + hit.detail : ''}.`; // card shows the city; Studio shows the fuller place
      placeInput.value = '';
      lastPushKey = null;                             // force a push for the new place
      setStatus(statusEl, `Location set to ${loc.label}.`, 'ok');
      refreshNow();
    } catch (e) {
      setStatus(statusEl, (e && e.message) || String(e), 'err');
    } finally {
      setBtn.disabled = false;
    }
  }
  setBtn.addEventListener('click', applyPlace);
  placeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); applyPlace(); } });

  unitsCb.addEventListener('change', () => {
    loc = weather.saveLocation({ units: unitsCb.checked ? 'C' : 'F' });
    lastPushKey = null;                               // unit changed — force a re-push
    refreshNow();
  });

  // Draw an initial preview at setup so the canvas shows a card the instant the tab is first opened.
  const initialWx = weather.getWeatherMock({ label: loc.label, units: loc.units });
  drawPreview(renderWeatherCard(initialWx));
}

// ---- slot cache + recents (client-side memory of what Studio pushed) ---------
// Honest by construction: the LCD is write-only, so these surfaces say "last pushed from Studio",
// never "on the device now". Cards + the device-bar overview + a recents gallery all read the same
// IndexedDB store (src/slots.js); Re-push re-derives frames from the cached source + settings.

const AREA_LABEL = { main: 'Beside the clock', picture: 'Picture page', gif: 'GIF page', startup: 'Power-on animation' };
const AREA_LABEL_SHORT = { main: 'Beside the clock', picture: 'Picture page', gif: 'GIF page', startup: 'Power-on' };
const AREA_TAB = { main: 'picture', picture: 'picture', gif: 'gif', startup: 'gif' };
const KIND_TAB = { image: 'picture', gif: 'gif', slideshow: 'slideshow' };
const KIND_FILE = { image: '#imageFile', gif: '#gifFile', slideshow: '#slideFile' };
// Which area cards render in which tab. 'main' appears in both editors that write it — each mirrors
// the same slot record, which is fine (one source of truth in IDB).
const CARD_CONTAINERS = [
  { id: 'cardsPicture', areas: ['main', 'picture'] },
  { id: 'cardsGif', areas: ['main', 'gif', 'startup'] },
  { id: 'cardsSlideshow', areas: ['picture'] },
];

// Now Playing pushes via the picture-page path (buildImageTransfer), so it owns the 'picture' area
// while live. The device-bar's global live readout covers the "main" reading of it.
const isLiveArea = (area) => npLive && area === 'picture';

// Decode a 96x160 RGB565-BE frame (the exact bytes buildImageTransfer sends) into a canvas context.
// The CSS upscales it nearest-neighbor so pixel icons and the 5x7 font stay crisp.
function drawFrame(ctx, frame) {
  const img = ctx.createImageData(proto.WIDTH, proto.HEIGHT);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  for (let i = 0, p = 0; i < frame.length; i += 2, p += 4) {
    const v = view.getUint16(i, false);
    img.data[p] = ((v >> 11) & 0x1f) << 3;      // R5 -> R8
    img.data[p + 1] = ((v >> 5) & 0x3f) << 2;   // G6 -> G8
    img.data[p + 2] = (v & 0x1f) << 3;          // B5 -> B8
    img.data[p + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
}

// ---- tiny DOM + time helpers ----
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
function mkBtn(label, cls, onClick) {
  const b = el('button', 'btn ' + (cls || ''), label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}
function relTime(ts) {
  const s = Math.max(0, Math.round((Date.now() - (ts || 0)) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} hr ago`;
  const d = Math.round(h / 24);
  return `${d} day${d === 1 ? '' : 's'} ago`;
}
function asFile(blob, name) {
  if (!blob) return null;
  if (typeof File !== 'undefined' && blob instanceof File) return blob;
  try { return new File([blob], name || 'file', { type: blob.type || 'application/octet-stream' }); }
  catch { return blob; }
}
function goToTab(name) {
  const sec = document.querySelector('.section-btn[data-section="lcd"]');
  if (sec) sec.click();
  const tab = document.querySelector(`.tab[data-tab="${name}"]`);
  if (tab) tab.click();
}

// Object-URL bookkeeping so thumbnails don't leak. Full re-render revokes the previous batch.
const objectURLs = new Set();
function objURL(blob) { const u = URL.createObjectURL(blob); objectURLs.add(u); return u; }
function revokeObjURLs() { for (const u of objectURLs) URL.revokeObjectURL(u); objectURLs.clear(); }

// GIF cards animate the ORIGINAL source on hover (the thumb is a static frame-0 PNG).
function wireGifHover(img, rec) {
  let hoverURL = null;
  img.addEventListener('mouseenter', () => {
    if (hoverURL || !rec.sourceBlob) return;
    hoverURL = URL.createObjectURL(rec.sourceBlob);
    img.dataset.staticSrc = img.src;
    img.src = hoverURL;
  });
  img.addEventListener('mouseleave', () => {
    if (hoverURL) { URL.revokeObjectURL(hoverURL); hoverURL = null; }
    if (img.dataset.staticSrc) img.src = img.dataset.staticSrc;
  });
}

// ---- capture (called from each Send handler after a successful push) ----
async function thumbFromFrame(frame, w, h) {
  try { return await slots.thumbFromImageData(new ImageData(image.frameToRGBA(frame), w, h)); }
  catch (e) { console.warn('[slots] thumb failed:', e); return null; }
}
async function capturePush({ area, name, kind, sourceBlob = null, sources = null, settings = {}, thumbBlob = null, frameCount = 1, fps = 0, pushedAt = Date.now() }) {
  try {
    const payload = { area, name, kind, sourceBlob, sources, settings, thumbBlob, frameCount, fps, pushedAt };
    await slots.saveSlot(area, payload);
    await slots.addRecent(payload);
    refreshSlotsUI();
  } catch (e) { console.warn('[slots] capture failed:', e); }
}

// ---- re-push (re-derive frames from cached source + settings, same pipeline as Send) ----
async function rePushSlot(slot, { onStatus = () => {}, onProgress = () => {} } = {}) {
  if (!connected) throw new Error('Connect the keyboard first.');
  if (slot.kind === 'slideshow') return rePushSlideshow(slot, { onStatus, onProgress });
  if (!slot.sourceBlob) throw new Error('Source not cached — use Replace to pick the file again.');
  const s = slot.settings || {};
  const area = slot.area;
  const src = slot.sourceBlob;

  if (slot.kind === 'gif') {
    const d = area === 'main' ? { w: proto.MP_W, h: proto.MP_H, max: proto.MP_MAX_FRAMES }
      : area === 'startup' ? { w: proto.SA_W, h: proto.SA_H, max: proto.SA_MAX_FRAMES }
      : { w: proto.GP_W, h: proto.GP_H, max: proto.GP_MAX_FRAMES };
    onStatus('Decoding GIF…');
    const frames = await gif.gifToFrames(src, { maxFrames: d.max, width: d.w, height: d.h, fit: s.fit || 'cover', sample: s.sample || 'first' });
    const fps = s.fps || slot.fps || 30;
    const packets = area === 'main' ? proto.buildMainPageGif(frames, fps)
      : area === 'startup' ? proto.buildStartupAnimation(frames, fps)
      : proto.buildGifPage(frames, fps);
    onStatus('Clearing the old GIF…');
    await guardedSend('Clear GIF (pre-upload)', null, proto.buildClearGif(), { gap: 2 });
    onStatus('Sending…');
    const ok = await sendGifWithProgress('Re-push GIF → ' + area, null, packets, onProgress);
    if (!ok) throw new Error('Send failed.');
    if (area === 'main') setNowShowing('clock');
    else if (area === 'gif') { await guardedSend('View → GIF', null, proto.buildView(proto.VIEW.GIF), { gap: 1 }); setNowShowing('gif'); }
    return;
  }

  // still image
  if (area === 'main') {
    onStatus('Rendering…');
    const frame = await image.imageToMainPageFrame(src, s);
    const packets = proto.buildMainPageImage(frame);
    onStatus('Clearing the old GIF…');
    await guardedSend('Clear GIF (pre-upload)', null, proto.buildClearGif(), { gap: 2 });
    onStatus('Sending…');
    const ok = await sendGifWithProgress('Re-push Picture → main page', null, packets, onProgress);
    if (!ok) throw new Error('Send failed.');
    setNowShowing('clock');
  } else {
    onStatus('Rendering…');
    const frame = await image.imageToFrame(src, s);
    const packets = proto.buildImageTransfer(frame);
    onStatus('Sending…');
    const ok = await sendAckGatedWithProgress('Re-push Picture → picture page', null, packets, onProgress);
    if (!ok) throw new Error('Send failed.');
    await ringChange({ type: 'add', item: { name: slot.name, thumbBlob: slot.thumbBlob, pushedAt: Date.now() } });
    await guardedSend('View → Picture', null, proto.buildView(proto.VIEW.PICTURE), { gap: 1 });
    setNowShowing('picture');
  }
}

async function rePushSlideshow(slot, { onStatus = () => {}, onProgress = () => {} } = {}) {
  const files = slot.sources;
  if (!Array.isArray(files) || !files.length) throw new Error('Slides not cached — re-add them in the Slideshow tab.');
  const s = slot.settings || {};
  onStatus('Clearing picture slots…');
  if (!(await guardedSend('Clear pictures', null, proto.buildClearPicture(), { gap: 2 }))) throw new Error('Clear failed.');
  await ringChange({ type: 'clear' });
  const n = files.length;
  for (let i = 0; i < n; i++) {
    onStatus(`Uploading slide ${i + 1} of ${n}…`);
    const frame = await image.imageToFrame(files[i], s);
    const packets = proto.buildImageTransfer(frame);
    const ok = await sendAckGatedWithProgress(`Re-push slide ${i + 1}/${n}`, null, packets, (f) => onProgress((i + f) / n));
    if (!ok) throw new Error('Send failed on slide ' + (i + 1));
    await ringChange({ type: 'add', item: { name: files[i].name || `Slide ${i + 1}`, thumbBlob: await thumbFromFrame(frame, proto.WIDTH, proto.HEIGHT), pushedAt: Date.now() } });
    if (i < n - 1) await sleep(200);
  }
  if (!await guardedSend('Slideshow → show', null, proto.buildView(proto.VIEW.PICTURE), { gap: 1 })) throw new Error('Could not switch to the slideshow.');
  setNowShowing('picture');
  // Note: re-push uploads the ring + shows slide 1, but the auto-cycle lives in the Slideshow tab —
  // open it and press Play to cycle.
}

// ---- card actions ----
async function doRePush(rec, statusEl) {
  if (!connected) { setStatus(statusEl, 'Connect the keyboard first.', 'err'); return; }
  setStatus(statusEl, 'Re-pushing…');
  try {
    await rePushSlot(rec, { onStatus: (m) => setStatus(statusEl, m) });
    setStatus(statusEl, 'Re-pushed.', 'ok');
    // Bump the slot's timestamp so the card reads fresh.
    if (rec.area) await slots.saveSlot(rec.area, { ...rec, pushedAt: Date.now() });
    refreshSlotsUI();
  } catch (e) { setStatus(statusEl, 'Re-push failed: ' + ((e && e.message) || e), 'err'); }
}
function doReplace(rec) {
  const tab = KIND_TAB[rec.kind] || 'picture';
  goToTab(tab);
  const input = document.querySelector(KIND_FILE[rec.kind] || '#imageFile');
  if (input) input.click();
}
async function doClear(area) {
  await slots.clearSlot(area);
  if (connected && confirm(`Cleared Studio's record of the ${AREA_LABEL[area]}. Also erase this area on the keyboard now?`)) {
    const packets = area === 'picture' ? proto.buildClearPicture() : proto.buildClearGif();
    const ok = await guardedSend('Clear ' + AREA_LABEL[area], null, packets, { gap: 2 });
    if (ok && area === 'picture') await ringChange({ type: 'clear' });
  }
  refreshSlotsUI();
}
function loadRecentIntoTab(rec) {
  const tab = KIND_TAB[rec.kind] || 'picture';
  goToTab(tab);
  const loader = tabLoaders[tab];
  if (loader && rec.sourceBlob) loader(asFile(rec.sourceBlob, rec.name), rec.settings && rec.settings.dest);
}

// ---- render: per-tab cards ----
function createSlotCard(area, slot) {
  const live = isLiveArea(area);
  const card = el('div', 'slot-card' + (live ? ' is-live' : ''));

  if (live) {
    card.appendChild(el('div', 'slot-card-thumb', '▶'));
  } else {
    const img = el('img', 'slot-card-thumb');
    img.alt = `Last pushed to ${AREA_LABEL[area]}`;
    if (slot.thumbBlob) img.src = objURL(slot.thumbBlob);
    if (slot.kind === 'gif' && slot.sourceBlob) wireGifHover(img, slot);
    card.appendChild(img);
  }

  const body = el('div', 'slot-card-body');
  body.appendChild(el('div', 'slot-card-area', AREA_LABEL[area]));
  if (live) {
    const labels = LIVE_LABELS[liveKind] || LIVE_LABELS.np;
    body.appendChild(el('div', 'slot-card-name', labels.card));
    body.appendChild(el('div', 'slot-card-when',
      npTrack && npTrack.title ? `${npTrack.title} — ${npTrack.artist || ''}`.replace(/ — $/, '') : labels.fallbackSub));
  } else {
    body.appendChild(el('div', 'slot-card-name', slot.name || AREA_LABEL[area]));
    const when = el('div', 'slot-card-when', `Last pushed from Studio · ${relTime(slot.pushedAt)}`);
    when.title = fmtDateTime(new Date(slot.pushedAt));
    body.appendChild(when);
    if (slot.sourceDropped) body.appendChild(el('div', 'slot-card-when', 'source not cached (low storage) — use Replace'));

    const actions = el('div', 'slot-card-actions');
    const status = el('p', 'slot-card-status statusline');
    const repush = mkBtn('Re-push', 'primary small', () => doRePush(slot, status));
    if (slot.sourceDropped) repush.disabled = true;
    actions.append(repush, mkBtn('Replace', 'small', () => doReplace(slot)), mkBtn('Clear', 'danger small', () => doClear(area)));
    body.append(actions, status);
  }
  card.appendChild(body);
  return card;
}

async function renderAllCards(map) {
  const slotMap = map || await slots.allSlots();
  for (const { id, areas } of CARD_CONTAINERS) {
    const container = document.getElementById(id);
    if (!container) continue;
    container.innerHTML = '';
    let count = 0;
    for (const area of areas) {
      const slot = slotMap[area];
      if (!slot && !isLiveArea(area)) continue;
      container.appendChild(createSlotCard(area, slot || { area, name: AREA_LABEL[area] }));
      count++;
    }
    container.hidden = count === 0;
  }
  renderBarOverview(slotMap);
}

// ---- render: device-bar overview strip ----
function renderBarOverview(map) {
  const wrap = document.getElementById('dbOverview');
  const thumbs = document.getElementById('dbThumbs');
  if (!wrap || !thumbs) return;
  thumbs.innerHTML = '';
  let count = 0;
  for (const area of slots.SLOT_AREAS) {
    const live = isLiveArea(area);
    const slot = map[area];
    if (!slot && !live) continue;
    const b = el('button', 'db-thumb' + (live ? ' is-live' : ''));
    b.type = 'button';
    b.dataset.area = area;
    const liveLabel = (LIVE_LABELS[liveKind] || LIVE_LABELS.np).card;
    b.title = live ? liveLabel : `${slot.name} — last pushed from Studio ${relTime(slot.pushedAt)}`;
    if (live) {
      b.appendChild(el('span', 'db-thumb-live', liveKind === 'weather' ? '☀' : '▶'));
    } else if (slot.thumbBlob) {
      const img = el('img'); img.src = objURL(slot.thumbBlob); img.alt = '';
      if (slot.kind === 'gif' && slot.sourceBlob) wireGifHover(img, slot);
      b.appendChild(img);
    }
    b.appendChild(el('span', 'db-thumb-area', AREA_LABEL_SHORT[area]));
    b.addEventListener('click', () => goToTab(AREA_TAB[area]));
    thumbs.appendChild(b);
    count++;
  }
  wrap.hidden = count === 0;
}

// ---- render: device-bar live readout (Now Playing / Weather) ----
function renderBarLive() {
  const stateEl = document.getElementById('nsState');
  const trackEl = document.getElementById('nsTrack');
  if (!stateEl || !trackEl) return;
  if (npLive) {
    // A live feature owns the screen — clear the static-view chips and light the live chip that owns
    // it (Weather → nsWeather, else Now Playing). setNowShowing early-returns while live, so this is
    // the only writer of the switch chips' pressed state until the loop stops.
    ['nsClock', 'nsPicture', 'nsGif'].forEach((id) => document.getElementById(id)?.setAttribute('aria-pressed', 'false'));
    const liveId = liveKind === 'weather' ? 'nsWeather' : 'nsNowPlaying';
    ['nsNowPlaying', 'nsWeather'].forEach((id) => document.getElementById(id)?.setAttribute('aria-pressed', String(id === liveId)));
    stateEl.textContent = (LIVE_LABELS[liveKind] || LIVE_LABELS.np).bar;
    stateEl.classList.add('is-live');
    if (npTrack && npTrack.title) {
      trackEl.textContent = `${npTrack.title} — ${npTrack.artist || ''}`.replace(/ — $/, '');
      trackEl.hidden = false;
    } else { trackEl.hidden = true; }
  } else {
    stateEl.classList.remove('is-live');
    trackEl.hidden = true;
    setNowShowing(lastView); // restore the normal view label + segment pressed state
  }
}

// Called by the Now Playing OR Weather loop: claim/release the live slot + keep the bar readout in
// step. `kind` names the owner ('np' | 'weather') so the bar/cards label it right; ignored on release.
function slotsLive(on, np, kind = 'np') {
  const newTrack = on && np ? { title: np.title, artist: np.artist } : (on ? npTrack : null);
  const newKind = on ? kind : 'np';
  const changed = on !== npLive || newKind !== liveKind || JSON.stringify(newTrack) !== JSON.stringify(npTrack);
  npLive = on;
  npTrack = newTrack;
  liveKind = newKind;
  renderBarLive();
  if (changed) refreshSlotsUI(); // only rebuild cards/overview when the live state actually moved
}

// ---- render: recents gallery ----
function createRecentCard(rec) {
  const card = el('div', 'recent-card' + (rec.pinned ? ' pinned' : ''));
  const img = el('img', 'recent-thumb');
  img.alt = rec.name;
  img.title = 'Load into tab';
  if (rec.thumbBlob) img.src = objURL(rec.thumbBlob);
  img.addEventListener('click', () => loadRecentIntoTab(rec));
  if (rec.kind === 'gif' && rec.sourceBlob) wireGifHover(img, rec);
  card.appendChild(img);

  const pin = mkBtn(rec.pinned ? '★' : '☆', 'small recent-pin' + (rec.pinned ? ' on' : ''), async () => {
    await slots.pinRecent(rec.id, !rec.pinned);
    refreshSlotsUI();
  });
  pin.title = rec.pinned ? 'Unpin' : 'Pin so the cap can’t evict it';
  card.appendChild(pin);

  card.appendChild(el('div', 'recent-name', rec.name));
  const meta = el('div', 'recent-meta', `${AREA_LABEL_SHORT[rec.area] || rec.area} · ${relTime(rec.pushedAt)}`);
  meta.title = `Last pushed from Studio · ${fmtDateTime(new Date(rec.pushedAt))}`;
  card.appendChild(meta);

  const actions = el('div', 'recent-actions');
  const status = el('p', 'slot-card-status statusline');
  actions.append(
    mkBtn('Re-push', 'primary small', () => doRePush(rec, status)),
    mkBtn('Load', 'small', () => loadRecentIntoTab(rec)),
    mkBtn('Remove', 'small', async () => { await slots.removeRecent(rec.id); refreshSlotsUI(); }),
  );
  card.append(actions, status);
  return card;
}

async function renderRecents() {
  const gallery = document.getElementById('recentsGallery');
  const countEl = document.getElementById('recentsCount');
  if (!gallery) return;
  const list = await slots.listRecents();
  gallery.innerHTML = '';
  for (const rec of list) gallery.appendChild(createRecentCard(rec));
  if (countEl) countEl.textContent = String(list.length);
}

// One entry point that rebuilds every slot surface from IDB. Revokes the previous object-URL batch
// first so thumbnails don't leak across refreshes.
async function refreshSlotsUI() {
  revokeObjURLs();
  const map = await slots.allSlots();
  await renderAllCards(map);
  await renderRecents();
  await renderRing();
}

// ---- the picture page's stored pictures, as Studio sent them ----
async function ringChange(op) {
  try { await slots.updateRing(op); } catch (e) { console.warn('[slots] ring update failed:', e); }
  renderRing();
}
async function renderRing() {
  const grid = document.getElementById('ringGrid');
  const count = document.getElementById('ringCount');
  const note = document.getElementById('ringNote');
  if (!grid) return;
  const ring = await slots.getRing();
  grid.innerHTML = '';
  ring.items.forEach((it, i) => {
    const tile = el('figure', 'ring-tile');
    const img = el('img');
    img.alt = it.name || `Picture ${i + 1}`;
    if (it.thumbBlob) img.src = objURL(it.thumbBlob);
    tile.title = `${it.name || 'Picture'}, sent ${relTime(it.pushedAt)}`;
    tile.append(img, el('figcaption', 'ring-idx', String(i + 1)));
    grid.appendChild(tile);
  });
  if (count) count.textContent = `${ring.items.length} of ${slots.RING_MAX}`;
  // The picture page is shown as the list below, so its single tile in the overview is only kept
  // while that list is empty (e.g. pictures sent before Studio kept the list).
  const tile = document.querySelector('#dbThumbs .db-thumb[data-area="picture"]');
  if (tile) tile.hidden = ring.items.length > 0;
  if (note) {
    note.hidden = !ring.uncertain;
    note.textContent = 'A picture was deleted with "Delete shown", so one of these may be gone.';
  }
}

// Restore all cards + recents on load.
function setupSlots() {
  refreshSlotsUI();
}

// ---- lighting (keyboard RGB — VIA RGB-matrix over the same HID interface) ----
// #RRGGBB -> [hue, sat] in VIA's 0-255 units. Drop value/brightness (that's the
// separate slider). h = round(hDeg/360*255), s = round(s*255).
function rgbToHueSat(hex) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) return { hue: 0, sat: 0 };
  const r = parseInt(m[1], 16) / 255;
  const g = parseInt(m[2], 16) / 255;
  const b = parseInt(m[3], 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let hDeg = 0;
  if (d !== 0) {
    if (max === r) hDeg = ((g - b) / d) % 6;
    else if (max === g) hDeg = (b - r) / d + 2;
    else hDeg = (r - g) / d + 4;
    hDeg *= 60;
    if (hDeg < 0) hDeg += 360;
  }
  const s = max === 0 ? 0 : d / max;
  return { hue: Math.round((hDeg / 360) * 255), sat: Math.round(s * 255) };
}

function setupLightingTab() {
  const controls = setupLightingControls();
  setupLightingCatalog(controls);
  setupLightingSideLed(controls);
  const fx = setupLightingSoftFx();
  setupLightingMusic(controls, fx);
  setupLightingPalettes(controls, fx);
}

function setupLightingControls() {
  const statusEl = $('#lightStatus');
  const brightness = $('#lightBrightness');
  const brightnessOut = $('#lightBrightnessOut');
  const effect = $('#lightEffect');
  const speed = $('#lightSpeed');
  const speedOut = $('#lightSpeedOut');
  const color = $('#lightColor');

  persist(brightness, 'lightBrightness', (el) => { brightnessOut.textContent = el.value; });
  persist(speed, 'lightSpeed', (el) => { speedOut.textContent = el.value; });
  persist(color, 'lightColor');

  const debounce = (fn, ms = 120) => {
    let t = null;
    return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
  };

  return { statusEl, brightness, brightnessOut, effect, speed, speedOut, color, debounce };
}

function setupLightingCatalog(controls) {
  const { statusEl, brightness, brightnessOut, effect, speed, speedOut, color, debounce } = controls;

  // ---- effect catalog + user curation --------------------------------------
  // The #lightEffect dropdown and the "Customize effects" toggle list both render from the same
  // catalog (src/effects.js), filtered to the user's enabled set. Curation is display-only — the
  // firmware still supports every effect. Default is ALL enabled; the set persists in localStorage.
  const EFFECT_SEL_KEY = 'al80.pref.lightEffect';
  const loadEnabled = () => {
    try { return effects.parseEnabled(localStorage.getItem(effects.STORAGE_KEY)) || new Set(effects.ALL_IDS); }
    catch { return new Set(effects.ALL_IDS); }
  };
  const saveEnabled = (set) => {
    try { localStorage.setItem(effects.STORAGE_KEY, effects.serializeEnabled(set)); } catch { /* storage unavailable */ }
  };
  let enabledEffects = effects.guardEnabled(loadEnabled());

  // Rebuild the dropdown to show only enabled effects, in catalog order. Keeps the current
  // selection if it's still enabled; otherwise falls back to the first enabled effect (never sends
  // a disabled one — the selection change here is silent, no 'change' event fires).
  const rebuildEffectDropdown = (preferId) => {
    const prev = preferId != null ? preferId : +effect.value;
    effect.textContent = '';
    for (const e of effects.filterEnabled(enabledEffects)) {
      const opt = document.createElement('option');
      opt.value = String(e.id);
      opt.textContent = e.name;
      effect.appendChild(opt);
    }
    effect.value = String(effects.pickSelected(enabledEffects, prev));
  };

  // Toggle list, grouped by category with a group-level "toggle all". Built once; syncToggles()
  // reflects state changes (including presets and the empty guard) without rebuilding the DOM.
  const toggleEls = [];   // { id, cb }
  const groupSyncers = []; // () => void — refresh a group header's checked/indeterminate state
  const effectCount = $('#effectCount');
  const updateCount = () => {
    if (effectCount) effectCount.textContent = `${enabledEffects.size} of ${effects.ALL_IDS.length}`;
  };
  const syncToggles = () => {
    for (const { id, cb } of toggleEls) cb.checked = enabledEffects.has(id);
    for (const s of groupSyncers) s();
    updateCount();
  };
  // Apply an enabled-set change: guard against empty, persist, rebuild dropdown, resync toggles.
  const applyEnabledChange = () => {
    enabledEffects = effects.guardEnabled(enabledEffects);
    saveEnabled(enabledEffects);
    rebuildEffectDropdown();
    syncToggles();
  };

  const renderToggles = () => {
    const container = $('#effectToggles');
    if (!container) return;
    container.textContent = '';
    for (const cat of effects.EFFECT_CATEGORIES) {
      const ids = effects.idsInCategory(cat.key);
      const group = document.createElement('div');
      group.className = 'effect-group';

      const header = document.createElement('label');
      header.className = 'inline effect-group-head';
      const groupCb = document.createElement('input');
      groupCb.type = 'checkbox';
      header.appendChild(groupCb);
      header.appendChild(document.createTextNode(' ' + cat.label));
      group.appendChild(header);

      for (const e of effects.effectsInCategory(cat.key)) {
        const row = document.createElement('label');
        row.className = 'inline effect-toggle';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = enabledEffects.has(e.id);
        cb.addEventListener('change', () => {
          if (cb.checked) enabledEffects.add(e.id); else enabledEffects.delete(e.id);
          applyEnabledChange();
        });
        row.appendChild(cb);
        row.appendChild(document.createTextNode(' ' + e.name));
        group.appendChild(row);
        toggleEls.push({ id: e.id, cb });
      }

      const syncGroup = () => {
        const on = ids.filter((id) => enabledEffects.has(id)).length;
        groupCb.checked = on === ids.length;
        groupCb.indeterminate = on > 0 && on < ids.length;
      };
      groupCb.addEventListener('change', () => {
        if (groupCb.checked) ids.forEach((id) => enabledEffects.add(id));
        else ids.forEach((id) => enabledEffects.delete(id));
        applyEnabledChange();
      });
      groupSyncers.push(syncGroup);
      container.appendChild(group);
    }
  };

  renderToggles();
  // Restore the last-selected effect (if still enabled), then draw the filtered dropdown + toggles.
  let savedEffectSel = null;
  try { savedEffectSel = localStorage.getItem(EFFECT_SEL_KEY); } catch { /* ignore */ }
  rebuildEffectDropdown(savedEffectSel != null ? +savedEffectSel : undefined);
  syncToggles();
  // Persist the selected effect across reloads (mirrors the old persist() on #lightEffect).
  effect.addEventListener('change', () => {
    try { localStorage.setItem(EFFECT_SEL_KEY, effect.value); } catch { /* ignore */ }
  });

  $('#effectsAll')?.addEventListener('click', () => { enabledEffects = new Set(effects.ALL_IDS); applyEnabledChange(); });
  $('#effectsRecommended')?.addEventListener('click', () => { enabledEffects = new Set(effects.RECOMMENDED_IDS); applyEnabledChange(); });



  // guardedSend only writes the status line on error; add a success confirmation so the
  // built-in controls narrate like the software-FX / palette paths do.
  const sendLight = async (label, packets, okMsg) => {
    if (await guardedSend(label, statusEl, packets)) setStatus(statusEl, okMsg, 'ok');
  };

  // VialRGB (custom firmware) sets the WHOLE mode in one report — effect + speed + HSV — so we track
  // the controls' state client-side and push the full mode on any change. The stock per-value builders
  // (buildLightEffect/Color/…) are for the stock firmware's channel-3 protocol and are ignored by the
  // custom firmware's VialRGB. brightness = HSV value.
  const lightState = () => {
    const { hue, sat } = rgbToHueSat(color.value);
    return { effect: +effect.value, speed: +speed.value, hue, sat, val: +brightness.value };
  };
  const pushLight = (okMsg) => {
    const s = lightState();
    return sendLight('Lighting', proto.buildVialRGB(s.effect, s), okMsg);
  };

  const sendBrightness = debounce(() => pushLight(`Brightness set to ${brightness.value}.`));
  brightness.addEventListener('input', () => {
    brightnessOut.textContent = brightness.value;
    sendBrightness();
  });

  effect.addEventListener('change', () =>
    pushLight(`Effect: ${effect.options[effect.selectedIndex].text}.`));

  const sendSpeed = debounce(() => pushLight(`Effect speed set to ${speed.value}.`));
  speed.addEventListener('input', () => {
    speedOut.textContent = speed.value;
    sendSpeed();
  });

  const sendColor = debounce(() => pushLight(`Color set to ${color.value}.`));
  color.addEventListener('input', sendColor);

}

function setupLightingSideLed(controls) {
  const { debounce } = controls;
  // ---- side LED bar (independent color for the three bar LEDs, indices 76-78) ----
  // Custom firmware raw-HID 0x47 (set color/mode) + 0x48 (save). Sends both so the choice sticks
  // across reboots — same guardedSend path as the built-in controls. When "independent" is off the
  // firmware lets the bar follow the key effect; we still send the color so it's remembered.
  const barStatusEl = $('#barStatus');
  const barColor = $('#barColor');
  const barBrightness = $('#barBrightness');
  const barBrightnessOut = $('#barBrightnessOut');
  const barIndependent = $('#barIndependent');
  persist(barColor, 'barColor');
  persist(barBrightness, 'barBrightness', (el) => { barBrightnessOut.textContent = el.value; });
  persist(barIndependent, 'barIndependent');

  const sendBar = async () => {
    const { hue, sat } = rgbToHueSat(barColor.value);
    const val = +barBrightness.value;
    const indep = barIndependent.checked;
    const packets = [proto.buildBarColor(hue, sat, val, indep), proto.buildBarSave()];
    const okMsg = indep ? `Side bar set to ${barColor.value}.` : 'Side bar following the keys.';
    if (await guardedSend('Side LED bar', barStatusEl, packets)) setStatus(barStatusEl, okMsg, 'ok');
  };
  const sendBarDebounced = debounce(sendBar);
  barColor.addEventListener('input', sendBarDebounced);
  barBrightness.addEventListener('input', () => {
    barBrightnessOut.textContent = barBrightness.value;
    sendBarDebounced();
  });
  barIndependent.addEventListener('change', sendBar);

}

function setupLightingSoftFx() {
  // ---- software effects (host-driven color animation) -----------------------
  // These stream SAVE-LESS colour reports, so they never touch the EEPROM, and Stop puts back the
  // effect the keyboard was running (holdLighting/releaseLighting). Exactly one effect runs
  // at a time — Start stops any other. A setTimeout chain (not rAF) drives the per-step delay; a
  // generation token + running flag cancel it cleanly on Stop, tab-switch, or disconnect.
  const fxStatus = $('#fxStatus');
  const strobeColorA = $('#strobeColorA');
  const strobeColorB = $('#strobeColorB');
  const strobeSpeed = $('#strobeSpeed');
  const strobeSpeedOut = $('#strobeSpeedOut');
  const cycleSpeed = $('#cycleSpeed');
  const cycleSpeedOut = $('#cycleSpeedOut');
  const breatheColorA = $('#breatheColorA');
  const breatheColorB = $('#breatheColorB');
  const breatheSpeed = $('#breatheSpeed');
  const breatheSpeedOut = $('#breatheSpeedOut');

  let fxToken = 0;      // bumped on every start/stop; a running loop bails when its token is stale
  let fxTimer = null;   // pending setTimeout handle
  let fxRunning = false;
  let fxInFlight = Promise.resolve();

  function stopFx() {
    const wasRunning = fxRunning;
    fxRunning = false;
    fxToken++;                                    // invalidate any in-flight loop iteration
    if (fxTimer) { clearTimeout(fxTimer); fxTimer = null; }
    if (wasRunning) releaseLighting(fxInFlight);  // back to the keyboard's own effect
  }
  lightingFxCtl.stop = stopFx;

  // One save-less color frame. Uses hid.send directly (not guardedSend) so animation frames don't
  // flood the device log — only errors are logged/surfaced. Returns false on failure.
  async function sendFrame(report) {
    try {
      fxInFlight = hid.send([report], { gap: 0 });
      await fxInFlight;
      return true;
    } catch (err) {
      const msg = (err && err.message) || String(err);
      devLog('Light FX frame', { packets: 1, error: msg });
      setStatus(fxStatus, 'Send failed: ' + msg, 'err');
      return false;
    }
  }

  // frameFn(i) -> {hue, sat} for step i; delayFn() -> ms until the next step.
  // sEl = which status line to narrate on (defaults to the effects one; palette passes its own).
  async function startFx(name, frameFn, delayFn, sEl = fxStatus) {
    stopFx();                                     // Start stops any other effect
    if (!connected) { setStatus(sEl, 'Connect first.', 'err'); return; }
    const token = ++fxToken;
    fxRunning = true;
    setStatus(sEl, `${name} — starting…`);
    // Nothing is saved: each frame sets Solid Color live, and the effect the keyboard was running is
    // read first so Stop can put it back.
    await holdLighting('custom');
    if (token !== fxToken || !fxRunning) return;  // Stop pressed during the read
    setStatus(sEl, `${name} running — press Stop to end.`, 'ok');
    let i = 0;
    const tick = async () => {
      if (token !== fxToken || !fxRunning) return;
      const { hue, sat } = frameFn(i);
      const sent = await sendFrame(proto.buildVialRGBColorLive(hue, sat));
      if (!sent) { stopFx(); return; }            // sendFrame already surfaced the error
      if (token !== fxToken || !fxRunning) return; // Stop pressed while the frame was in flight
      i++;
      fxTimer = setTimeout(tick, Math.max(10, delayFn()));
    };
    tick();
  }

  const lerp = (a, b, t) => a + (b - a) * t;
  // Shortest-path interpolation on the 0..255 hue wheel (avoids sweeping the long way round).
  function lerpHue(a, b, t) {
    let d = b - a;
    if (d > 128) d -= 256; else if (d < -128) d += 256;
    return ((a + d * t) % 256 + 256) % 256;
  }

  // Strobe: alternate A/B every `ms/color`. Pickers are read live so edits apply mid-run.
  strobeSpeed.addEventListener('input', () => { strobeSpeedOut.textContent = strobeSpeed.value; });
  strobeSpeedOut.textContent = strobeSpeed.value;
  $('#strobeStart').addEventListener('click', () =>
    startFx('Strobe',
      (i) => rgbToHueSat((i % 2 === 0 ? strobeColorA : strobeColorB).value),
      () => +strobeSpeed.value));
  $('#strobeStop').addEventListener('click', async () => {
    stopFx();
    setStatus(fxStatus, 'Stopped. Back to your lighting.');
  });

  // Cycle: rainbow hue sweep 0→255 at full saturation.
  cycleSpeed.addEventListener('input', () => { cycleSpeedOut.textContent = cycleSpeed.value; });
  cycleSpeedOut.textContent = cycleSpeed.value;
  $('#cycleStart').addEventListener('click', () =>
    startFx('Cycle',
      (i) => ({ hue: i % 256, sat: 255 }),
      () => +cycleSpeed.value));
  $('#cycleStop').addEventListener('click', () => {
    stopFx();
    setStatus(fxStatus, 'Stopped. Back to your lighting.');
  });

  // Breathe: triangle interpolate hue/sat A→B→A over N steps.
  const BREATHE_STEPS = 64;
  breatheSpeed.addEventListener('input', () => { breatheSpeedOut.textContent = breatheSpeed.value; });
  breatheSpeedOut.textContent = breatheSpeed.value;
  $('#breatheStart').addEventListener('click', () =>
    startFx('Breathe',
      (i) => {
        const a = rgbToHueSat(breatheColorA.value);
        const b = rgbToHueSat(breatheColorB.value);
        const half = BREATHE_STEPS / 2;
        const phase = i % BREATHE_STEPS;
        const t = phase <= half ? phase / half : (BREATHE_STEPS - phase) / half; // 0→1→0
        return { hue: Math.round(lerpHue(a.hue, b.hue, t)), sat: Math.round(lerp(a.sat, b.sat, t)) };
      },
      () => +breatheSpeed.value));
  $('#breatheStop').addEventListener('click', async () => {
    stopFx();
    setStatus(fxStatus, 'Stopped. Back to your lighting.');
  });

  return { startFx, stopFx, lerp, lerpHue };
}

function setupLightingMusic(controls, fx) {
  const { stopFx } = fx;
  const { brightness, effect, speed, color } = controls;

  // ---- music-reactive lighting (opt-in) -------------------------------------
  // Captures shared audio in the browser (getDisplayMedia, behind the Start gesture) and draws it on
  // the keys with src/musicviz.js. On the custom firmware every frame is a per-key live override
  // (0x49), which the keyboard drops on Stop, so its own effect comes straight back. Stock firmware
  // only gets Glow as one save-less colour, and Stop puts its saved lighting back.
  const musicStatus = $('#musicStatus');
  const musicMode = $('#musicMode');
  const musicStyleNote = $('#musicStyleNote');
  const musicColours = $('#musicColours');
  const musicBars = $('#musicBars');
  const musicBarsOut = $('#musicBarsOut');
  const musicColor = $('#musicColor');
  const musicCap = $('#musicCap');
  const musicCapOut = $('#musicCapOut');
  const musicLevel = $('#musicLevel');
  const musicLevelOut = $('#musicLevelOut');
  const musicDecay = $('#musicDecay');
  const musicDecayOut = $('#musicDecayOut');
  const musicThreshold = $('#musicThreshold');
  const musicThresholdOut = $('#musicThresholdOut');
  const musicThresholdLabel = (value) => {
    const pct = Math.max(0, Math.min(40, Math.round(+value || 0)));
    if (pct === 0) return 'Off';
    if (pct <= 3) return 'Very sensitive';
    if (pct <= 8) return 'Normal';
    if (pct <= 18) return 'Less sensitive';
    return 'Only loud';
  };
  const renderMusicThreshold = () => {
    if (musicThreshold && musicThresholdOut) musicThresholdOut.textContent = musicThresholdLabel(musicThreshold.value);
  };
  // Shows the INPUT level in dB, so "the lights are dim" and "the audio is quiet" can be told apart.
  const renderMusicLevel = (input = null) => {
    const db = input ? 20 * Math.log10(input) : -Infinity;
    const live = input != null && Number.isFinite(db);
    if (musicLevel) musicLevel.value = live ? Math.max(0, Math.min(100, (db + 60) / 60 * 100)) : 0;
    if (musicLevelOut) musicLevelOut.textContent = input == null ? '--' : live ? `${Math.round(db)} dB` : 'silent';
  };
  const STYLE_NOTES = {
    follow: 'The whole board takes the colour of the sound: red for bass, through green, to blue and violet for treble. It glides rather than jumps.',
    one: 'Your colour on the whole board, brightening and dimming with the music.',
    spectrum: 'Bars across the keys: bass on the left, treble on the right, rising from the bottom row as it gets louder.',
    'spectrum-fine': 'Spectrum with narrower bars: choose how many below.',
    piano: 'One key per note. Each row is an octave, lowest at the bottom; each column is one of the 12 notes, C on the left. Best with piano and clear melodies; it reacts about a sixth of a second late.',
    ripples: 'Each beat sends a ring out from the middle of the board.',
    glow: 'The whole board brightens and dims with the music, slowly enough not to flicker.',
  };
  const currentStyle = () => (viz.STYLES.includes(musicMode.value) ? musicMode.value : viz.STYLE.FOLLOW);
  const renderMusicStyle = () => {
    const style = currentStyle();
    if (musicStyleNote) musicStyleNote.textContent = STYLE_NOTES[style] || '';
    // Follow picks its own colours and One colour always uses the picker.
    const hasColours = style !== viz.STYLE.FOLLOW && style !== viz.STYLE.ONE;
    musicColours?.closest('.music-control')?.toggleAttribute('hidden', !hasColours);
    const usesPicker = style === viz.STYLE.ONE || (hasColours && musicColours?.value === 'one');
    musicColor?.closest('.music-control')?.toggleAttribute('hidden', !usesPicker);
    musicBars?.closest('.music-control')?.toggleAttribute('hidden', style !== viz.STYLE.SPECTRUM_FINE);
  };
  // Carry over the style chosen in the first version of music mode.
  try {
    const OLD = { picked: 'one', follow: 'follow', zones: 'spectrum', pulse: 'ripples', breathe: 'glow' };
    const old = localStorage.getItem('al80.pref.musicMode');
    if (localStorage.getItem('al80.pref.musicStyle') == null && OLD[old]) localStorage.setItem('al80.pref.musicStyle', OLD[old]);
  } catch { /* storage unavailable */ }
  persist(musicMode, 'musicStyle');
  if (!viz.STYLES.includes(musicMode.value)) musicMode.value = viz.STYLE.FOLLOW;
  if (musicColours) persist(musicColours, 'musicColours');
  musicMode.addEventListener('change', renderMusicStyle);
  musicColours?.addEventListener('change', renderMusicStyle);
  if (musicColor) persist(musicColor, 'musicColor');
  renderMusicStyle();
  persist(musicCap, 'musicCap255', (el) => { musicCapOut.textContent = el.value; });
  if (musicBars) {
    persist(musicBars, 'musicBarsFine', (el) => { musicBarsOut.textContent = el.value; });
    musicBars.addEventListener('input', () => { musicBarsOut.textContent = musicBars.value; });
  }
  persist(musicDecay, 'musicDecay', (el) => { musicDecayOut.textContent = el.value + '%'; });
  if (musicThreshold) persist(musicThreshold, 'musicThreshold', renderMusicThreshold);
  musicCap.addEventListener('input', () => { musicCapOut.textContent = musicCap.value; });
  musicDecay.addEventListener('input', () => { musicDecayOut.textContent = musicDecay.value + '%'; });
  musicThreshold?.addEventListener('input', renderMusicThreshold);
  renderMusicThreshold();

  let audioToken = 0, rafId = null, mediaStream = null, audioCtx = null, liveOn = false, heldForStock = false;
  // Serializes this loop's sends. hid.send has no write queue, so two concurrent calls interleave
  // their sendReport()s in arbitrary order — see clearLive for why that ordering matters.
  let musicInFlight = Promise.resolve();

  // The firmware re-arms its live override on ANY 0x49, so the stop must go out after the last frame
  // already on the wire, or a late frame undoes it until the 500 ms idle timeout. Chain, don't race.
  function clearLive() {
    if (!liveOn) return;
    liveOn = false;
    musicInFlight = musicInFlight
      .catch(() => {})
      .then(() => hid.send([proto.buildLiveStop()], { gap: 0 }))
      .catch(() => {});
  }

  const perKeyOptions = [...musicMode.options].filter((o) => viz.PER_KEY.has(o.value));

  function stopMusic() {
    audioToken++;
    if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    const stream = mediaStream;
    const context = audioCtx;
    mediaStream = null;
    audioCtx = null;
    clearLive();
    if (heldForStock) { heldForStock = false; releaseLighting(musicInFlight); }
    perKeyOptions.forEach((o) => { o.disabled = false; });
    try { stream?.getTracks().forEach((t) => t.stop()); } catch { /* already gone */ }
    try { context?.close(); } catch { /* already closed */ }
    renderMusicLevel();
  }
  // Chain into the shared lighting-stop so tab-away / disconnect / section-switch cover music too.
  const prevLightingStop = lightingFxCtl.stop;
  lightingFxCtl.stop = () => { prevLightingStop(); stopMusic(); };

  const detectFw = () =>
    music.detectFirmware((report, match, ms) => viaTransact(report, match, ms), 400);

  // Re-entry guard: a second Start during setup would cancel both attempts (each stale cleanup bumps
  // the token the newer call holds).
  let musicStarting = false;
  async function startMusic() {
    if (musicStarting) return;
    musicStarting = true;
    try { await startMusicSetup(); } finally { musicStarting = false; }
  }

  async function startMusicSetup() {
    stopFx(); stopMusic();                          // exclusive with every other effect
    // Any Stop/disconnect/section switch during an await below bumps audioToken; checked after each.
    const startToken = audioToken;
    if (!connected) { setStatus(musicStatus, 'Connect first.', 'err'); return; }
    if (!navigator.mediaDevices?.getDisplayMedia) {
      setStatus(musicStatus, 'This browser can\'t capture system audio (Chrome/Edge on Windows).', 'err');
      return;
    }
    setStatus(musicStatus, 'Choose an audio source…');
    const fwPromise = detectFw();
    try {
      mediaStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true, systemAudio: 'include', windowAudio: 'system' });
    } catch {
      setStatus(musicStatus, 'Screen/audio share was cancelled.', 'err');
      return;
    }
    if (startToken !== audioToken) { stopMusic(); return; }
    if (!mediaStream.getAudioTracks().length) {
      stopMusic();
      setStatus(musicStatus, 'No shared audio. Start again and choose a source with audio.', 'err');
      return;
    }
    mediaStream.getVideoTracks().forEach((t) => t.stop());       // we only want the audio track
    const audioTrack = mediaStream.getAudioTracks()[0];
    audioTrack.addEventListener('ended', () => {
      if (!mediaStream?.getAudioTracks().includes(audioTrack)) return;
      stopMusic();
      setStatus(musicStatus, 'Shared audio ended. Start again to resume.', 'err');
    });
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    try {
      await audioCtx.resume();
    } catch (err) {
      if (startToken === audioToken) {
        stopMusic();
        setStatus(musicStatus, 'Could not start audio input: ' + ((err && err.message) || err), 'err');
      }
      return;
    }
    if (startToken !== audioToken) { stopMusic(); return; }
    if (audioCtx.state !== 'running') {
      stopMusic();
      setStatus(musicStatus, 'Audio input did not start. Try Start again.', 'err');
      return;
    }
    const srcNode = audioCtx.createMediaStreamSource(mediaStream);
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = viz.fftSizeFor(currentStyle()); // 2048 (~23 Hz per bin); Piano 8192 (~6 Hz)
    analyser.smoothingTimeConstant = 0.3;          // musicviz does its own timed smoothing
    analyser.minDecibels = viz.MIN_DB;
    analyser.maxDecibels = viz.MAX_DB;
    srcNode.connect(analyser);                     // NEVER analyser.connect(destination)
    const sampleRate = audioCtx.sampleRate;
    const barCount = () => viz.barsFor(currentStyle(), musicBars ? +musicBars.value : viz.BANDS);
    let bins = viz.bandBins(sampleRate, analyser.fftSize, barCount());
    let pianoBins = viz.noteBins(sampleRate, analyser.fftSize);

    setStatus(musicStatus, 'Checking the firmware…');
    const fw = await fwPromise;
    if (startToken !== audioToken) { stopMusic(); return; }
    if (fw !== 'custom') {
      // Stock firmware can only show one colour at a time: the whole-board styles, on Solid Color,
      // with the saved lighting put back on Stop.
      perKeyOptions.forEach((o) => { o.disabled = true; });
      if (viz.PER_KEY.has(currentStyle())) { musicMode.value = viz.STYLE.FOLLOW; renderMusicStyle(); }
      await holdLighting('stock');
      heldForStock = true;
      if (startToken !== audioToken) { stopMusic(); return; }
      if (!await guardedSend('Music → Solid Color', musicStatus, [proto.buildLightSet(proto.LIGHT.EFFECT, [1])])) { stopMusic(); return; }
      if (startToken !== audioToken) { stopMusic(); return; }
    }

    let freq = new Uint8Array(analyser.frequencyBinCount);
    let wave = new Uint8Array(analyser.fftSize);
    const state = viz.newVizState(barCount());
    const token = ++audioToken;
    const frameMs = fw === 'custom' ? 1000 / 30 : 1000 / 40;
    let lastFrameAt = null;
    setStatus(musicStatus, fw === 'custom' ? 'Playing along. Press Stop to go back to your lighting.' : 'Playing along (stock firmware: whole-board styles only). Press Stop to go back to your lighting.', 'ok');

    const tick = async (now) => {
      if (token !== audioToken) return;
      if (lastFrameAt != null && now - lastFrameAt < frameMs) {
        rafId = requestAnimationFrame(tick);
        return;
      }
      const dt = lastFrameAt == null ? frameMs : now - lastFrameAt;
      lastFrameAt = now;
      const style = currentStyle();
      // Styles and the bar count can change while running: resize the analysis to match.
      const wantFft = viz.fftSizeFor(style);
      if (analyser.fftSize !== wantFft) {
        analyser.fftSize = wantFft;
        freq = new Uint8Array(analyser.frequencyBinCount);
        wave = new Uint8Array(analyser.fftSize);
        bins = viz.bandBins(sampleRate, wantFft, barCount());
        pianoBins = viz.noteBins(sampleRate, wantFft);
      } else if (bins.length !== Math.max(viz.MIN_BARS, Math.min(viz.MAX_BARS, barCount()))) {
        bins = viz.bandBins(sampleRate, wantFft, barCount());
      }
      analyser.getByteFrequencyData(freq);
      analyser.getByteTimeDomainData(wave);
      const cap = Math.max(0, Math.min(255, +musicCap.value || 0)) / 255;
      const threshold = musicThreshold ? +musicThreshold.value / 100 * 0.5 : 0.02;
      const fall = Math.max(0, Math.min(100, +musicDecay.value || 0)) / 100;
      const picked = musicColor ? rgbToHueSat(musicColor.value) : { hue: 0, sat: 255 };
      const colour = { rainbow: style !== viz.STYLE.ONE && musicColours?.value !== 'one', hue: picked.hue, sat: picked.sat };
      const an = viz.analyse(freq, wave, state, { bins, now, dt, threshold, fall });
      if (style === viz.STYLE.PIANO) viz.analyseNotes(freq, state, { noteBins: pianoBins, dt, fall, active: an.active });
      renderMusicLevel(viz.waveRms(wave));
      let packets;
      if (fw === 'custom') {
        packets = proto.buildLiveFrame(viz.render(style, an, state, { now, dt, cap, colour }));
      } else {
        packets = music.pickSaveLessCommand('stock', viz.boardHSV(style, an, state, { dt, cap, colour }));
      }
      try {
        musicInFlight = musicInFlight.catch(() => {}).then(() => hid.send(packets, { gap: 0 }));
        // Set BEFORE the await: a Stop landing mid-send must still know to clear the override.
        if (fw === 'custom') liveOn = true;
        await musicInFlight;
      } catch (err) {
        const msg = (err && err.message) || String(err);
        devLog('Music frame', { error: msg });
        setStatus(musicStatus, 'Send failed: ' + msg, 'err');
        stopMusic();
        return;
      }
      if (token !== audioToken) return;
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  }

  $('#musicStart').addEventListener('click', startMusic);
  $('#musicStop').addEventListener('click', () => { stopMusic(); setStatus(musicStatus, 'Stopped. Back to your lighting.'); });

  // Manual lighting changes take control before their own send handlers run, and must not be undone
  // by the restore that a stopping animation would otherwise send.
  const takeOver = () => { forgetHeldLighting(); lightingFxCtl.stop(); };
  effect.addEventListener('change', takeOver, { capture: true });
  color.addEventListener('input', takeOver, { capture: true });
  brightness.addEventListener('input', takeOver, { capture: true });
  speed.addEventListener('input', takeOver, { capture: true });
}

function setupLightingPalettes(controls, fx) {
  const { startFx, stopFx, lerp, lerpHue } = fx;
  const { brightness, brightnessOut, speed, speedOut } = controls;

  // ---- palettes (multi-color presets, GLOBAL board animation) ---------------
  // A palette is an ordered list of color stops. Three modes animate the WHOLE board through them,
  // one color at a time: Cycle (smooth loop stop→stop→…→first), Breathe (same path, eased in/out at
  // each stop), Strobe (hard-switch, no interpolation). Runs on the shared startFx loop, so it's the
  // same "one animation at a time / save-less / stops on Stop, tab-away, disconnect" machinery as the
  // fixed effects above. Named {stops, mode, speed} presets live in localStorage.
  const paletteStopsEl = $('#paletteStops');
  const paletteAddStop = $('#paletteAddStop');
  const paletteMode = $('#paletteMode');
  const paletteSpeed = $('#paletteSpeed');
  const paletteSpeedOut = $('#paletteSpeedOut');
  const paletteStatus = $('#paletteStatus');
  const palettePresetSelect = $('#palettePresetSelect');
  const palettePresetName = $('#palettePresetName');
  const palettePresetSave = $('#palettePresetSave');
  const palettePresetDelete = $('#palettePresetDelete');

  const PALETTE_MIN = 2;
  const PALETTE_MAX = 6;
  const PALETTE_STEPS_PER_SEG = 48; // interpolation resolution per stop→stop segment (cycle/breathe)
  const PRESET_KEY = 'al80.palettePresets';

  // No red/blue "police" combos in the seeds.
  const DEFAULT_PRESETS = {
    Sunset:      { stops: ['#ff8c42', '#ff4d8d', '#8a2be2'], mode: 'cycle', speed: 40 },
    Ocean:       { stops: ['#1fb9b0', '#1f7ae0', '#0b3a8a'], mode: 'breathe', speed: 60 },
    Forest:      { stops: ['#1f8a3a', '#8ad11f'], mode: 'cycle', speed: 50 },
    Ember:       { stops: ['#e01f1f', '#ff7a1f', '#ffd11f'], mode: 'strobe', speed: 120 },
    Vaporwave:   { stops: ['#ff6ac1', '#22d3ee', '#a855f7'], mode: 'cycle', speed: 40 },
    Miami:       { stops: ['#ff2d95', '#14e0c8'], mode: 'breathe', speed: 55 },
    Aurora:      { stops: ['#2fe07a', '#1fb9b0', '#8a5cf6'], mode: 'cycle', speed: 45 },
    Lavender:    { stops: ['#7c3aed', '#b794f6', '#f0abfc'], mode: 'breathe', speed: 65 },
    Candy:       { stops: ['#ff7ab8', '#7affc4'], mode: 'breathe', speed: 55 },
    Neon:        { stops: ['#a3ff12', '#ff12d1', '#12e0ff'], mode: 'cycle', speed: 35 },
    Galaxy:      { stops: ['#5b21b6', '#c026d3', '#3b5bdb'], mode: 'cycle', speed: 45 },
    'Rose Gold': { stops: ['#ff9a8b', '#ffd194', '#ff6f91'], mode: 'breathe', speed: 65 },
    Mint:        { stops: ['#0fb39a', '#4fe0b0'], mode: 'breathe', speed: 55 },
  };

  // Current editor state. Seeded from Sunset so the row isn't empty on first paint.
  let paletteStops = DEFAULT_PRESETS.Sunset.stops.slice();

  // localStorage helpers — tolerant of quota/parse failures (private mode, disabled storage).
  function loadPresets() {
    try { return JSON.parse(localStorage.getItem(PRESET_KEY)) || {}; } catch { return {}; }
  }
  function savePresets(obj) {
    try { localStorage.setItem(PRESET_KEY, JSON.stringify(obj)); } catch { /* storage unavailable */ }
  }
  // Tombstones: names of curated defaults the user deleted, so the merge below doesn't
  // resurrect them on the next load.
  const TOMBSTONE_KEY = 'al80.palettePresets.deletedDefaults';
  function loadTombstones() {
    try { return new Set(JSON.parse(localStorage.getItem(TOMBSTONE_KEY)) || []); } catch { return new Set(); }
  }
  function saveTombstones(set) {
    try { localStorage.setItem(TOMBSTONE_KEY, JSON.stringify([...set])); } catch { /* storage unavailable */ }
  }
  // Merge in any curated defaults the browser doesn't have yet: first run gets them all,
  // and existing users pick up newly-added sets without losing their own saved presets.
  {
    const firstRun = localStorage.getItem(PRESET_KEY) == null;
    const have = loadPresets();
    const tombstoned = loadTombstones();
    let added = false;
    for (const [name, p] of Object.entries(DEFAULT_PRESETS)) {
      if (!(name in have) && !tombstoned.has(name)) { have[name] = p; added = true; }
    }
    if (firstRun || added) savePresets(have);
  }

  function refreshPresetDropdown(selectName) {
    const presets = loadPresets();
    const names = Object.keys(presets);
    palettePresetSelect.innerHTML = '';
    if (!names.length) {
      const opt = document.createElement('option');
      opt.value = ''; opt.textContent = '(no presets)'; opt.disabled = true;
      palettePresetSelect.appendChild(opt);
      return;
    }
    names.forEach((name) => {
      const opt = document.createElement('option');
      opt.value = name; opt.textContent = name;
      palettePresetSelect.appendChild(opt);
    });
    if (selectName && presets[selectName]) palettePresetSelect.value = selectName;
  }

  // Rebuild the stop row from `paletteStops`. Each stop: a color input, ◀/▶ reorder, and × remove.
  // Editing a stop mutates paletteStops live, so a running animation picks it up next frame.
  function renderStops() {
    paletteStopsEl.innerHTML = '';
    paletteStops.forEach((hex, i) => {
      const stop = document.createElement('div');
      stop.className = 'palette-stop';

      const picker = document.createElement('input');
      picker.type = 'color';
      picker.value = hex;
      picker.className = 'device-action';
      picker.disabled = !connected;
      picker.title = `Stop ${i + 1}`;
      picker.addEventListener('input', () => { paletteStops[i] = picker.value; });
      stop.appendChild(picker);

      const nav = document.createElement('div');
      nav.className = 'palette-stop-nav';
      const left = document.createElement('button');
      left.type = 'button'; left.className = 'palette-move'; left.textContent = '◀';
      left.title = 'Move left'; left.disabled = i === 0;
      left.addEventListener('click', () => {
        if (i === 0) return;
        [paletteStops[i - 1], paletteStops[i]] = [paletteStops[i], paletteStops[i - 1]];
        renderStops();
      });
      const right = document.createElement('button');
      right.type = 'button'; right.className = 'palette-move'; right.textContent = '▶';
      right.title = 'Move right'; right.disabled = i === paletteStops.length - 1;
      right.addEventListener('click', () => {
        if (i === paletteStops.length - 1) return;
        [paletteStops[i + 1], paletteStops[i]] = [paletteStops[i], paletteStops[i + 1]];
        renderStops();
      });
      nav.append(left, right);
      stop.appendChild(nav);

      const rm = document.createElement('button');
      rm.type = 'button'; rm.className = 'palette-stop-remove'; rm.textContent = '×';
      rm.title = 'Remove stop'; rm.setAttribute('aria-label', `Remove color stop ${i + 1}`);
      rm.disabled = paletteStops.length <= PALETTE_MIN;
      rm.addEventListener('click', () => {
        if (paletteStops.length <= PALETTE_MIN) return;
        paletteStops.splice(i, 1);
        renderStops();
      });
      stop.appendChild(rm);

      paletteStopsEl.appendChild(stop);
    });
    // add-stop is connection-gated (device-action) plus capped at PALETTE_MAX.
    paletteAddStop.disabled = !connected || paletteStops.length >= PALETTE_MAX;
  }

  // frameFn(i) for the shared startFx loop. Reads stops/mode LIVE so mid-run edits apply.
  function paletteFrame(i) {
    const cols = paletteStops.map(rgbToHueSat);
    const n = cols.length;
    if (n === 0) return { hue: 0, sat: 0 };
    if (n === 1) return cols[0];
    const mode = paletteMode.value;
    if (mode === 'strobe') return cols[i % n];       // hard switch, one stop per step
    // cycle / breathe: n segments (…→first), PALETTE_STEPS_PER_SEG steps each, shortest-path hue lerp.
    const seg = Math.floor(i / PALETTE_STEPS_PER_SEG) % n;
    let t = (i % PALETTE_STEPS_PER_SEG) / PALETTE_STEPS_PER_SEG;
    if (mode === 'breathe') t = t * t * (3 - 2 * t); // smoothstep — ease in/out through each stop
    const from = cols[seg];
    const to = cols[(seg + 1) % n];
    return { hue: Math.round(lerpHue(from.hue, to.hue, t)), sat: Math.round(lerp(from.sat, to.sat, t)) };
  }

  function applyPreset(name) {
    const p = loadPresets()[name];
    if (!p) return;
    let stops = Array.isArray(p.stops) ? p.stops.slice(0, PALETTE_MAX) : [];
    if (stops.length < PALETTE_MIN) stops = DEFAULT_PRESETS.Sunset.stops.slice();
    paletteStops = stops;
    paletteMode.value = PALETTE_MODES.has(p.mode) ? p.mode : 'cycle';
    paletteSpeed.value = String(Math.max(10, Math.min(300, +p.speed || 40)));
    paletteSpeedOut.textContent = paletteSpeed.value;
    renderStops();
    setStatus(paletteStatus, `Loaded "${name}".`, 'ok');
  }

  paletteAddStop.addEventListener('click', () => {
    if (paletteStops.length >= PALETTE_MAX) return;
    paletteStops.push(paletteStops[paletteStops.length - 1] || '#5b9dff');
    renderStops();
  });

  paletteSpeed.addEventListener('input', () => { paletteSpeedOut.textContent = paletteSpeed.value; });

  palettePresetSelect.addEventListener('change', () => {
    if (palettePresetSelect.value) applyPreset(palettePresetSelect.value);
  });

  palettePresetSave.addEventListener('click', () => {
    const name = (palettePresetName.value || '').trim();
    if (!name) { setStatus(paletteStatus, 'Enter a name to save.', 'err'); return; }
    const presets = loadPresets();
    if (name in presets && !confirm(`A preset named "${name}" already exists. Overwrite it?`)) return;
    presets[name] = { stops: paletteStops.slice(), mode: paletteMode.value, speed: +paletteSpeed.value };
    savePresets(presets);
    { const t = loadTombstones(); if (t.delete(name)) saveTombstones(t); } // un-tombstone a re-created default
    refreshPresetDropdown(name);
    palettePresetName.value = '';
    setStatus(paletteStatus, `Saved "${name}".`, 'ok');
  });

  palettePresetDelete.addEventListener('click', () => {
    const name = palettePresetSelect.value;
    if (!name) return;
    const presets = loadPresets();
    if (!(name in presets)) return;
    delete presets[name];
    savePresets(presets);
    // If it's a curated default, remember the deletion so it doesn't come back on reload.
    if (name in DEFAULT_PRESETS) { const t = loadTombstones(); t.add(name); saveTombstones(t); }
    refreshPresetDropdown();
    setStatus(paletteStatus, `Deleted "${name}".`, 'ok');
  });

  $('#paletteStart').addEventListener('click', () =>
    startFx('Palette', paletteFrame, () => +paletteSpeed.value || 40, paletteStatus));
  $('#paletteStop').addEventListener('click', () => {
    stopFx();
    setStatus(paletteStatus, 'Stopped. Back to your lighting.');
  });

  refreshPresetDropdown();
  paletteSpeedOut.textContent = paletteSpeed.value;
  renderStops();

  // initial read-outs
  brightnessOut.textContent = brightness.value;
  speedOut.textContent = speed.value;
}

// ---- clear actions (moved into Picture / GIF editors) -----------------------
function setupClearActions() {
  $('#clearGif').addEventListener('click', async () => {
    if (!confirm('Erase the stored GIF on the keyboard? This cannot be undone.')) return;
    const statusEl = $('#gifStatus');
    setStatus(statusEl, 'Clearing GIF…');
    const ok = await guardedSend('Clear GIF', statusEl, proto.buildClearGif(), { gap: 2 });
    if (ok) setStatus(statusEl, 'GIF cleared.', 'ok');
  });

  // Stored-pictures ring management. Studio can't read which slot is on the LCD, so the flow is:
  // Next rotates the ring (PK_TOGGLE_PIC), Delete shown wipes whatever's currently displayed
  // (PK_DEL_PIC, no index), Clear all wipes the whole 16-slot ring.
  const spStatus = $('#storedPicturesStatus');
  $('#picNext').addEventListener('click', async () => {
    setStatus(spStatus, 'Rotating to next picture…');
    const ok = await guardedSend('Picture → next', spStatus, proto.buildNextPicture(), { gap: 1 });
    if (ok) setStatus(spStatus, 'Advanced to the next stored picture — check the LCD.', 'ok');
  });

  $('#picDeleteShown').addEventListener('click', async () => {
    if (!confirm("Delete the picture currently on the keyboard's screen?")) return;
    setStatus(spStatus, 'Deleting shown picture…');
    const ok = await guardedSend('Delete shown picture', spStatus, proto.buildDeletePicture(), { gap: 2 });
    if (ok) {
      setStatus(spStatus, 'Deleted the shown picture. Press Next to check the next one.', 'ok');
      ringChange({ type: 'deleteShown' });
    }
  });

  $('#picClearAll').addEventListener('click', async () => {
    if (!confirm('Erase ALL 16 stored pictures on the keyboard? This cannot be undone.')) return;
    setStatus(spStatus, 'Clearing all pictures…');
    const ok = await guardedSend('Clear all pictures', spStatus, proto.buildClearAllPictures(), { gap: 2 });
    if (ok) {
      setStatus(spStatus, 'All stored pictures deleted.', 'ok');
      ringChange({ type: 'clear' });
    }
  });
}

// ---- keymap (was "shortcuts") — offline, no device --------------------------
// Normalize PRESETS (grouped catalog) into [{group, items:[{label, keycode}]}].
function normalizePresets(presets) {
  if (!presets) return [];
  if (Array.isArray(presets)) {
    // Could be [{group, keys/items/presets:[...]}] or a flat [{label,keycode}].
    if (presets.length && (presets[0].group || presets[0].name) && (presets[0].items || presets[0].keys || presets[0].presets)) {
      return presets.map((g) => ({
        group: g.group || g.name || 'Presets',
        items: normalizeItems(g.items || g.keys || g.presets),
      }));
    }
    return [{ group: 'Presets', items: normalizeItems(presets) }];
  }
  // Object map: { "Group Name": [ ...items ] }
  return Object.entries(presets).map(([group, items]) => ({ group, items: normalizeItems(items) }));
}

function normalizeItems(items) {
  if (!items) return [];
  const arr = Array.isArray(items) ? items : Object.entries(items).map(([label, keycode]) => ({ label, keycode }));
  return arr.map((it) => {
    if (typeof it === 'string') return { label: it, keycode: it };
    return {
      label: it.label || it.name || it.title || it.keycode || it.code || String(it),
      keycode: it.keycode || it.code || it.via || it.value || it.label || '',
    };
  });
}

// Build the keycode picker catalog: a few synthesized "basic" groups (letters,
// numbers, F-keys, common editing/nav/mods) that the PRESETS library doesn't
// carry, followed by the existing PRESETS groups (media, layers, mod-tap, etc.).
function buildPickerGroups() {
  const letters = { group: 'Letters', items: [] };
  for (let i = 0; i < 26; i++) {
    const l = String.fromCharCode(65 + i);
    letters.items.push({ label: l, keycode: 'KC_' + l });
  }
  const numbers = { group: 'Numbers', items: [] };
  for (let i = 0; i <= 9; i++) numbers.items.push({ label: String(i), keycode: 'KC_' + i });

  const fkeys = { group: 'Function keys', items: [] };
  for (let i = 1; i <= 12; i++) fkeys.items.push({ label: 'F' + i, keycode: 'KC_F' + i });

  const common = {
    group: 'Common',
    items: [
      { label: 'Esc', keycode: 'KC_ESC' }, { label: 'Tab', keycode: 'KC_TAB' },
      { label: 'Enter', keycode: 'KC_ENT' }, { label: 'Space', keycode: 'KC_SPC' },
      { label: 'Backspace', keycode: 'KC_BSPC' }, { label: 'Delete', keycode: 'KC_DEL' },
      { label: 'Caps Lock', keycode: 'KC_CAPS' }, { label: 'Grave `', keycode: 'KC_GRV' },
      { label: 'Minus -', keycode: 'KC_MINS' }, { label: 'Equal =', keycode: 'KC_EQL' },
      { label: 'Up', keycode: 'KC_UP' }, { label: 'Down', keycode: 'KC_DOWN' },
      { label: 'Left', keycode: 'KC_LEFT' }, { label: 'Right', keycode: 'KC_RGHT' },
      { label: 'Home', keycode: 'KC_HOME' }, { label: 'End', keycode: 'KC_END' },
      { label: 'Page Up', keycode: 'KC_PGUP' }, { label: 'Page Down', keycode: 'KC_PGDN' },
      { label: 'Left Ctrl', keycode: 'KC_LCTL' }, { label: 'Left Shift', keycode: 'KC_LSFT' },
      { label: 'Left Alt', keycode: 'KC_LALT' }, { label: 'Left GUI', keycode: 'KC_LGUI' },
      { label: 'Transparent', keycode: 'KC_TRNS' }, { label: 'No-op', keycode: 'KC_NO' },
    ],
  };
  return [common, letters, numbers, fkeys, ...normalizePresets(keymap.PRESETS)];
}

// Compact label shown on a key cap.
function keyCapLabel(kc) {
  if (!kc || kc === 'KC_NO') return '';
  if (kc === 'KC_TRNS' || kc === 'KC_TRANSPARENT') return '▽';
  if (kc.startsWith('KC_')) return kc.slice(3);
  return kc; // MO(1), LT(1,KC_ESC), LGUI(KC_1), CUSTOM(22), MACRO(1)…
}


class KeymapEditor {
  constructor() {
    this.AL = keymap.AL80;
    this.ROWS = this.AL.MATRIX_ROWS;
    this.COLS = this.AL.MATRIX_COLS;
    this.LAYER_SIZE = this.AL.LAYER_SIZE;
    this.LAYER_COUNT = this.AL.LAYER_COUNT;

    this.statusEl = $('#keymapStatus');
    this.layerSel = $('#layerSelect');
    this.grid = $('#keyGrid');
    this.encCwEl = $('#encCw');
    this.encCcwEl = $('#encCcw');
    this.readBtn = $('#keymapRead');
    this.writeBtn = $('#keymapWrite');
    this.testerToggle = $('#testerToggle');
    this.testerStatus = $('#testerStatus');

    this.picker = $('#keycodePicker');
    this.pickerTargetEl = $('#pickerTarget');
    this.pickerSearch = $('#pickerSearch');
    this.pickerBody = $('#pickerBody');
    this.pickerCustom = $('#pickerCustom');
    this.pickerApply = $('#pickerApply');
    this.pickerClose = $('#pickerClose');
    this.deviceStatus = $('#deviceStatus');

    this.state = keymap.factoryKeymap ? keymap.factoryKeymap()
      : (keymap.emptyKeymap ? keymap.emptyKeymap() : { layers: [], encoders: [[]], macros: [] });
    this.currentLayer = 0;
    this.pickerTarget = null;
    this.keyEls = new Map();
    this.pickerGroups = buildPickerGroups();

    this.U = 44;
    this.GAP = 4;
    this.pickerReturnFocus = null;
    this.testerTimer = null;
    this.testerPollInFlight = false;
  }

  init() {
    wireTablistArrows(this.layerSel);

    this.encCwEl.addEventListener('click', () => this.openPicker({ type: 'enc', cw: true }));
    this.encCcwEl.addEventListener('click', () => this.openPicker({ type: 'enc', cw: false }));
    this.pickerSearch.addEventListener('input', () => this.renderPickerList(this.pickerSearch.value));
    this.pickerApply.addEventListener('click', () => {
      const kc = this.pickerCustom.value.trim();
      if (kc) this.applyKeycode(kc);
    });
    this.pickerCustom.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); this.pickerApply.click(); }
    });
    this.pickerClose.addEventListener('click', () => this.closePicker());
    this.picker.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab' || this.picker.hidden) return;
      const list = [...this.picker.querySelectorAll('button, input, [tabindex]:not([tabindex="-1"])')]
        .filter((el) => !el.disabled && el.offsetParent !== null);
      if (!list.length) return;
      const first = list[0], last = list[list.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });
    this.picker.addEventListener('click', (e) => { if (e.target === this.picker) this.closePicker(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !this.picker.hidden) this.closePicker();
    });

    this.readBtn.addEventListener('click', () => this.readFromDevice());
    this.writeBtn.addEventListener('click', () => this.writeToDevice());

    keymapTesterCtl.stop = () => this.stopTester();
    this.testerToggle.addEventListener('click', () => {
      if (this.testerTimer || this.testerStarting) { this.stopTester(); return; }
      if (!connected) { setStatus(this.statusEl, 'Connect first.', 'err'); return; }
      this.startTester();
    });

    $('#fwRead').addEventListener('click', async () => {
      if (!connected) return;
      setStatus(this.deviceStatus, 'Reading…');
      try {
        // VIA's own firmware-version field is 0 on nearly every keyboard, so ask what else the
        // firmware can tell: the open firmware's 0x4C diagnostic (build, battery), Vial, VIA protocol.
        const diag = await viaTransact([0x4c], (x) => x[0] === 0x4c, 300).catch(() => null);
        const build = diag && diag.length > 61 ? diag[61] : 0;
        const protocol = await viaTransact(proto.buildViaProtocolVersion(), (x) => x[0] === 0x01, 400)
          .then(proto.parseViaProtocolVersion, () => 0);
        const vial = await viaTransact(proto.buildVialUnlockStatus(), (x) => !!proto.parseVialUnlockStatus(x), 300)
          .then(proto.parseVialUnlockStatus, () => null);
        const rep = await viaTransact(proto.buildFirmwareVersion(), (d) => d[0] === 0x02 && d[1] === 0x04, 500).catch(() => null);
        const ver = rep ? ((rep[2] << 24) | (rep[3] << 16) | (rep[4] << 8) | rep[5]) >>> 0 : 0;
        if (!build && !protocol && !vial && !rep) {
          $('#fwVersion').textContent = 'no reply';
          setStatus(this.deviceStatus, 'No reply from the keyboard.', 'err');
          return;
        }
        const name = build ? `AL80 open firmware, build ${build}` : vial ? 'Vial firmware' : 'Stock (VIA) firmware';
        const details = [];
        if (protocol) details.push(`VIA protocol ${protocol}`);
        if (vial) details.push('Vial');
        if (ver) details.push(`version ${ver}`);
        if (build) {
          const charge = ['on battery', 'charging', 'full'][diag[59]] || '';
          details.push(`battery ${diag[58]}%${charge ? ' (' + charge + ')' : ''}`);
        }
        $('#fwVersion').textContent = name + (details.length ? ' · ' + details.join(' · ') : '');
        setStatus(this.deviceStatus, '');
      } catch (err) {
        $('#fwVersion').textContent = 'no reply';
        setStatus(this.deviceStatus, 'Firmware read failed: ' + ((err && err.message) || err), 'err');
      }
    });

    $('#identifyBtn').addEventListener('click', async () => {
      if (!connected) return;
      if (await guardedSend('Identify', this.deviceStatus, [proto.buildDeviceIndication()], { gap: 1 }))
        setStatus(this.deviceStatus, 'Sent — the board should flash its lights.', 'ok');
    });

    $('#keymapResetBtn').addEventListener('click', async () => {
      if (!connected) return;
      if (!confirm('Reset the keyboard to its factory keymap? Your remaps on the device will be cleared (re-import your VIA JSON to undo).')) return;
      if (await guardedSend('Reset keymap', this.deviceStatus, [proto.buildKeymapReset()], { gap: 1 })) {
        setStatus(this.deviceStatus, 'Keymap reset to factory — re-reading…', 'ok');
        $('#keymapRead').click();
      }
    });

    $('#keymapImport').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const text = await file.text();
        let payload;
        try { payload = JSON.parse(text); } catch { payload = text; }
        this.state = keymap.importKeymap(payload);
        for (let L = 0; L < this.LAYER_COUNT; L++) this.ensureLayer(L);
        this.currentLayer = 0;
        this.renderLayerSelect();
        this.refreshCaps();
        this.renderEncoder();
        setStatus(this.statusEl, connected
          ? `Imported ${file.name}. It's only in the editor so far: click Write to keyboard to put it on the keyboard.`
          : `Imported ${file.name}. Connect and click Write to keyboard to put it on the keyboard.`, 'ok');
      } catch (err) {
        setStatus(this.statusEl, 'Import failed: ' + ((err && err.message) || err), 'err');
      }
    });

    $('#keymapExport').addEventListener('click', () => {
      try {
        const data = keymap.exportKeymap(this.state);
        const json = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
        const blob = new Blob([json], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'al80-keymap.json';
        a.click();
        URL.revokeObjectURL(url);
        setStatus(this.statusEl, 'Exported al80-keymap.json', 'ok');
      } catch (err) {
        setStatus(this.statusEl, 'Export failed: ' + ((err && err.message) || err), 'err');
      }
    });

    for (let L = 0; L < this.LAYER_COUNT; L++) this.ensureLayer(L);
    this.renderLayerSelect();
    this.renderGrid();
    this.renderEncoder();
  }

  ensureLayer(L) {
    if (!Array.isArray(this.state.layers)) this.state.layers = [];
    if (!Array.isArray(this.state.layers[L]) || this.state.layers[L].length < this.LAYER_SIZE) {
      const cur = Array.isArray(this.state.layers[L]) ? this.state.layers[L] : [];
      const fill = L === 0 ? 'KC_NO' : 'KC_TRNS';
      this.state.layers[L] = Array.from({ length: this.LAYER_SIZE }, (_, i) => cur[i] ?? fill);
    }
  }

  ensureEncoder(L) {
    if (!Array.isArray(this.state.encoders)) this.state.encoders = [];
    if (!Array.isArray(this.state.encoders[0])) this.state.encoders[0] = [];
    if (!Array.isArray(this.state.encoders[0][L])) this.state.encoders[0][L] = ['KC_VOLD', 'KC_VOLU'];
  }

  kcAt(L, idx) {
    this.ensureLayer(L);
    return this.state.layers[L][idx];
  }

  applyCap(el, kc) {
    const label = keyCapLabel(kc);
    el.textContent = label;
    el.title = `${kc}  (row ${el.dataset.row}, col ${el.dataset.col})`;
    el.classList.toggle('key-tight', label.length > 3 && label.length <= 5);
    el.classList.toggle('key-wrap', label.length > 5);
    el.classList.toggle('k-trns', kc === 'KC_TRNS' || kc === 'KC_TRANSPARENT');
    el.classList.toggle('k-no', !kc || kc === 'KC_NO');
  }

  renderGrid() {
    this.grid.style.width = 16 * this.U + 'px';
    this.grid.style.height = 6 * this.U + 'px';
    this.grid.innerHTML = '';
    this.keyEls.clear();
    keymap.AL80_LAYOUT.forEach(([r, c, x, y, w]) => {
      const idx = keymap.matrixIndex(r, c);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'key';
      btn.style.left = x * this.U + 'px';
      btn.style.top = y * this.U + 'px';
      btn.style.width = w * this.U - this.GAP + 'px';
      btn.style.height = this.U - this.GAP + 'px';
      btn.dataset.idx = String(idx);
      btn.dataset.row = String(r);
      btn.dataset.col = String(c);
      this.applyCap(btn, this.kcAt(this.currentLayer, idx));
      btn.addEventListener('click', () => this.openPicker({ type: 'key', idx, row: r, col: c }));
      this.grid.appendChild(btn);
      this.keyEls.set(idx, btn);
    });
  }

  refreshCaps() {
    this.keyEls.forEach((el, idx) => this.applyCap(el, this.kcAt(this.currentLayer, idx)));
    this.grid.querySelectorAll('.key.selected').forEach((e) => e.classList.remove('selected'));
  }

  renderLayerSelect() {
    this.layerSel.innerHTML = '';
    for (let L = 0; L < this.LAYER_COUNT; L++) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'layer-btn';
      b.textContent = 'L' + L;
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(L === this.currentLayer));
      b.tabIndex = L === this.currentLayer ? 0 : -1;
      b.addEventListener('click', () => {
        this.currentLayer = L;
        this.renderLayerSelect();
        this.refreshCaps();
        this.renderEncoder();
      });
      this.layerSel.appendChild(b);
    }
  }

  renderEncoder() {
    this.ensureEncoder(this.currentLayer);
    const [ccw, cw] = this.state.encoders[0][this.currentLayer];
    this.encCwEl.textContent = keyCapLabel(cw) || '—';
    this.encCwEl.title = cw;
    this.encCcwEl.textContent = keyCapLabel(ccw) || '—';
    this.encCcwEl.title = ccw;
  }

  renderPickerList(filter = '') {
    const f = filter.trim().toLowerCase();
    this.pickerBody.innerHTML = '';
    this.pickerGroups.forEach((g) => {
      const items = g.items.filter(
        (it) => !f || it.label.toLowerCase().includes(f) || it.keycode.toLowerCase().includes(f),
      );
      if (!items.length) return;
      const wrap = document.createElement('div');
      wrap.className = 'preset-group';
      const h = document.createElement('h4');
      h.textContent = g.group;
      wrap.appendChild(h);
      const chips = document.createElement('div');
      chips.className = 'preset-chips';
      items.forEach((it) => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'preset-chip';
        chip.append(document.createTextNode(it.label + ' '));
        const code = document.createElement('code');
        code.textContent = it.keycode;
        chip.appendChild(code);
        chip.addEventListener('click', () => this.applyKeycode(it.keycode));
        chips.appendChild(chip);
      });
      wrap.appendChild(chips);
      this.pickerBody.appendChild(wrap);
    });
  }

  openPicker(target) {
    this.pickerReturnFocus = document.activeElement;
    this.pickerTarget = target;
    this.grid.querySelectorAll('.key.selected').forEach((e) => e.classList.remove('selected'));
    if (target.type === 'key') {
      this.keyEls.get(target.idx)?.classList.add('selected');
      this.pickerTargetEl.textContent = `key (row ${target.row}, col ${target.col}) · layer ${this.currentLayer}`;
      this.pickerCustom.value = this.kcAt(this.currentLayer, target.idx);
    } else {
      this.pickerTargetEl.textContent = `encoder ${target.cw ? 'CW (turn right)' : 'CCW (turn left)'} · layer ${this.currentLayer}`;
      this.ensureEncoder(this.currentLayer);
      this.pickerCustom.value = this.state.encoders[0][this.currentLayer][target.cw ? 1 : 0];
    }
    this.pickerSearch.value = '';
    this.renderPickerList('');
    this.picker.hidden = false;
    this.pickerSearch.focus();
  }

  closePicker() {
    this.picker.hidden = true;
    this.pickerTarget = null;
    this.grid.querySelectorAll('.key.selected').forEach((e) => e.classList.remove('selected'));
    if (this.pickerReturnFocus && typeof this.pickerReturnFocus.focus === 'function') this.pickerReturnFocus.focus();
    this.pickerReturnFocus = null;
  }

  applyKeycode(kc) {
    const t = this.pickerTarget;
    if (!t) return;
    if (t.type === 'key') this.setKey(t, kc);
    else this.setEncoder(t, kc);
    this.closePicker();
  }

  async setKey(t, kc) {
    this.ensureLayer(this.currentLayer);
    this.state.layers[this.currentLayer][t.idx] = kc;
    const el = this.keyEls.get(t.idx);
    if (el) this.applyCap(el, kc);
    const num = keymap.keycodeToNumber(kc);
    if (!connected) {
      setStatus(this.statusEl, `Set ${kc} (offline — connect or export to apply).`);
      return;
    }
    if (num == null) {
      setStatus(this.statusEl, `Saved ${kc} to model, but it's an unknown token — not written to the device.`, 'err');
      return;
    }
    await guardedSend(`Keymap L${this.currentLayer} → ${kc}`, this.statusEl, [
      proto.buildKeymapSet(this.currentLayer, t.row, t.col, num),
    ]);
    setStatus(this.statusEl, `Wrote ${kc} to layer ${this.currentLayer}.`, 'ok');
  }

  async setEncoder(t, kc) {
    this.ensureEncoder(this.currentLayer);
    this.state.encoders[0][this.currentLayer][t.cw ? 1 : 0] = kc;
    this.renderEncoder();
    const num = keymap.keycodeToNumber(kc);
    if (!connected) {
      setStatus(this.statusEl, `Set encoder ${t.cw ? 'CW' : 'CCW'} → ${kc} (offline).`);
      return;
    }
    if (num == null) {
      setStatus(this.statusEl, `Unknown token ${kc} — not written to the device.`, 'err');
      return;
    }
    await guardedSend(`Encoder ${t.cw ? 'CW' : 'CCW'} → ${kc}`, this.statusEl, [
      proto.buildEncoderSet(this.currentLayer, 0, t.cw, num),
    ]);
    setStatus(this.statusEl, `Wrote encoder ${t.cw ? 'CW' : 'CCW'} on layer ${this.currentLayer}.`, 'ok');
  }

  // Make the keyboard match the editor: read what's on it, write only the keys that differ (each
  // write is a flash write), one at a time with its reply, then read back to confirm.
  async writeToDevice() {
    if (!connected) { setStatus(this.statusEl, 'Connect first.', 'err'); return; }
    if (!confirm('Write the keymap shown here to the keyboard? Keys that differ are replaced on all layers.')) return;
    this.readBtn.disabled = true;
    this.writeBtn.disabled = true;
    try {
      setStatus(this.statusEl, 'Reading the keyboard to see what differs…');
      const { writes, unknown } = keymap.keymapWrites(this.state.layers, await this.readDeviceKeycodes(), this.COLS);
      for (let i = 0; i < writes.length; i++) {
        const w = writes[i];
        setStatus(this.statusEl, `Writing ${i + 1} of ${writes.length}: layer ${w.layer} → ${w.token}`);
        await viaTransact(proto.buildKeymapSet(w.layer, w.row, w.col, w.kc),
          (d) => d[0] === 0x05 && d[1] === w.layer && d[2] === w.row && d[3] === w.col, 600);
      }
      const after = await this.readDeviceKeycodes();
      const left = keymap.keymapWrites(this.state.layers, after, this.COLS).writes;
      if (left.length) {
        setStatus(this.statusEl, `Wrote ${writes.length} key(s), but ${left.length} still differ on the keyboard (first: layer ${left[0].layer} ${left[0].token}).`, 'err');
      } else if (!writes.length) {
        setStatus(this.statusEl, 'The keyboard already matches — nothing to write.', 'ok');
      } else {
        setStatus(this.statusEl, `Wrote ${writes.length} key(s) to the keyboard and read them back.` +
          (unknown.length ? ` Skipped ${unknown.length} unknown key(s).` : ''), 'ok');
      }
      devLog('Keymap write', { writes: writes.length, unknown: unknown.length, left: left.length });
    } catch (err) {
      const msg = (err && err.message) || String(err);
      setStatus(this.statusEl, 'Write failed: ' + msg, 'err');
      devLog('Keymap write', { error: msg });
    } finally {
      this.readBtn.disabled = !connected;
      this.writeBtn.disabled = !connected;
    }
  }

  // The keyboard's keymap as 16-bit keycodes: current[layer][matrix index].
  async readDeviceKeycodes() {
    let layerCount = this.LAYER_COUNT;
    try {
      const lc = await viaTransact(proto.buildViaLayerCount(), (d) => d[0] === 0x11);
      if (lc[1]) layerCount = Math.min(lc[1], this.LAYER_COUNT);
    } catch { /* fall back to AL80 default */ }

    const perLayer = this.ROWS * this.COLS * 2;
    const total = layerCount * perLayer;
    const buf = new Uint8Array(total);
    for (let off = 0; off < total; off += 28) {
      const size = Math.min(28, total - off);
      const rep = await viaTransact(proto.buildKeymapGetBuffer(off, size), (d) => d[0] === 0x12);
      for (let i = 0; i < size; i++) buf[off + i] = rep[4 + i] ?? 0;
    }
    const current = [];
    for (let L = 0; L < layerCount; L++) {
      current.push(Array.from({ length: this.LAYER_SIZE }, (_, k) => {
        const o = L * perLayer + k * 2;
        return (buf[o] << 8) | buf[o + 1];
      }));
    }
    return current;
  }

  async readFromDevice() {
    if (!connected) { setStatus(this.statusEl, 'Connect first.', 'err'); return; }
    this.readBtn.disabled = true;
    setStatus(this.statusEl, 'Reading keymap from keyboard…');
    try {
      const current = await this.readDeviceKeycodes();
      const layerCount = current.length;
      for (let L = 0; L < layerCount; L++) {
        this.ensureLayer(L);
        for (let k = 0; k < this.LAYER_SIZE; k++) this.state.layers[L][k] = keymap.numberToKeycode(current[L][k]);
      }
      for (let L = 0; L < layerCount; L++) {
        this.ensureEncoder(L);
        for (const cw of [true, false]) {
          try {
            const r = await viaTransact(proto.buildEncoderGet(L, 0, cw), (d) => d[0] === 0x14);
            this.state.encoders[0][L][cw ? 1 : 0] = keymap.numberToKeycode((r[4] << 8) | r[5]);
          } catch { /* leave model value */ }
        }
      }
      this.refreshCaps();
      this.renderEncoder();
      setStatus(this.statusEl, `Read ${layerCount} layer(s) from the keyboard.`, 'ok');
      devLog('Keymap read', { ok: true });
    } catch (err) {
      const msg = (err && err.message) || String(err);
      setStatus(this.statusEl, 'Read failed: ' + msg, 'err');
      devLog('Keymap read', { error: msg });
    } finally {
      this.readBtn.disabled = !connected;
    }
  }

  // The switch-matrix reply layout depends on the VIA protocol version (12+ adds a row-offset byte),
  // and Vial firmware only reports key presses once unlocked. Both are settled before polling.
  async startTester() {
    this.testerStarting = true;
    this.testerToggle.textContent = 'Stop key tester';
    this.testerToggle.setAttribute('aria-pressed', 'true');
    try {
      const ver = await viaTransact(proto.buildViaProtocolVersion(), (x) => x[0] === 0x01, 400).catch(() => null);
      this.testerProtocol = proto.parseViaProtocolVersion(ver);
      const status = await viaTransact(proto.buildVialUnlockStatus(), (x) => !!proto.parseVialUnlockStatus(x), 300)
        .then(proto.parseVialUnlockStatus, () => null);
      if (status && !status.unlocked) {
        const unlocked = await this.vialUnlock(status.keys);
        if (!this.testerStarting) return; // stopped while unlocking
        if (!unlocked) {
          this.stopTester();
          this.testerStatus.textContent = 'Not unlocked. This firmware only shares key presses after the unlock; try again and hold the keys until it finishes.';
          return;
        }
        this.testerRelock = true;
      }
      if (!this.testerStarting) return;
      this.testerActiveLayer = -1;
      this.testerStatus.textContent = 'Polling switch matrix — press keys to see them light up.';
      this.testerTimer = setInterval(() => this.pollMatrix(), 80);
    } finally {
      this.testerStarting = false;
    }
  }

  // Vial unlock: start it, then poll while the user holds the unlock keys (shown highlighted).
  async vialUnlock(keys) {
    const keyEls = keys.map((k) => this.keyEls.get(k.row * this.COLS + k.col)).filter(Boolean);
    keyEls.forEach((el) => el.classList.add('pressed'));
    this.testerStatus.textContent = 'This firmware asks for an unlock first: hold the highlighted keys (Esc + Left Ctrl) for about 5 seconds.';
    try {
      await viaTransact(proto.buildVialUnlockStart(), (x) => x[0] === 0xfe && x[1] === 0x06, 300).catch(() => {});
      const deadline = Date.now() + 30000;
      while (this.testerStarting && Date.now() < deadline) {
        await sleep(100);
        const poll = await viaTransact(proto.buildVialUnlockPoll(), (x) => !!proto.parseVialUnlockPoll(x), 300)
          .then(proto.parseVialUnlockPoll, () => null);
        if (!poll) continue;
        if (poll.unlocked) return true;
        this.testerStatus.textContent = `Keep holding the highlighted keys… ${Math.ceil(poll.counter / 10)} s`;
      }
      return false;
    } finally {
      keyEls.forEach((el) => el.classList.remove('pressed'));
    }
  }

  stopTester() {
    this.testerStarting = false;
    if (this.testerTimer) { clearInterval(this.testerTimer); this.testerTimer = null; }
    this.keyEls.forEach((el) => el.classList.remove('pressed'));
    this.testerToggle.textContent = 'Start key tester';
    this.testerToggle.setAttribute('aria-pressed', 'false');
    this.testerStatus.textContent = '';
    if (this.testerRelock) {
      // Lock again: an unlocked Vial board lets any app read every key press.
      this.testerRelock = false;
      viaTransact(proto.buildVialLock(), (x) => x[0] === 0xfe && x[1] === 0x08, 300).catch(() => {});
    }
  }

  async pollMatrix() {
    if (this.testerPollInFlight) return;
    this.testerPollInFlight = true;
    let d;
    try {
      d = await viaTransact(proto.buildSwitchMatrixState(this.testerProtocol),
        (x) => x[0] === 0x02 && x[1] === 0x03, 250);
    } catch (err) {
      this.testerStatus.textContent = 'Tester: ' + ((err && err.message) || err);
      return;
    } finally {
      this.testerPollInFlight = false;
    }
    const rows = proto.decodeSwitchMatrix(d, this.testerProtocol, this.AL.MATRIX_ROWS, this.COLS);
    const held = [];
    this.keyEls.forEach((_el, idx) => {
      const row = Math.floor(idx / this.COLS), col = idx % this.COLS;
      if (Math.floor((rows[row] || 0) / 2 ** col) % 2 === 1) held.push(idx);
    });
    // The keyboard doesn't report its layer, but the keymap says which held keys switch layers
    // (Fn = MO(1), a Caps Lock set to LT(2,...)), so the view follows the layer the keyboard is on.
    const active = keymap.activeLayerFor(this.state.layers, held, 0);
    if (active !== this.testerActiveLayer) {
      this.testerActiveLayer = active;
      if (this.currentLayer !== active) {
        this.currentLayer = active;
        this.renderLayerSelect();
        this.refreshCaps();
        this.renderEncoder();
      }
    }
    const showing = this.currentLayer === active;
    this.keyEls.forEach((el, idx) => el.classList.toggle('pressed', showing && held.includes(idx)));
    this.testerStatus.textContent = showing
      ? `Keyboard is on layer ${active}. Press keys to see them light up.`
      : `Keyboard is on layer ${active}; you're viewing layer ${this.currentLayer}. Presses show on layer ${active}.`;
  }
}

function setupKeymap() {
  new KeymapEditor().init();
}


// ---- go ---------------------------------------------------------------------
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
