import * as THREE from 'three';
import { $, DEG, HOOKS, MAG_POLE, SHARED, geomagLat, grid, gridPixels, haveGrid, isLive, kpForecast, reducedMotion, renderPlaces, setViewTime, showGrid, snapshotAt, subsolar, sunDir, sunElevation, toVec } from '../core.js';

// Time scrubber: drag through the past day and the next few days.
// NOAA only publishes the detailed oval for now, so any other moment is modelled from the Kp index:
// an oval fixed in geomagnetic latitude and magnetic local time that grows toward the equator with Kp.
// Close to now the live grid is blended in so nothing jumps.

const HOUR = 3600000;
const PAST = 24 * HOUR, FUTURE = 72 * HOUR;
const SNAP = 30 * 60000;              // closer than this to now counts as now
const BLEND = 75 * 60000;             // live grid fades into the model over this long either side of now
const PLAY_SECONDS = 12;
const N = 360 * 181;

// ---------- The oval model ----------
// Per cell, once: absolute geomagnetic latitude and the cosine and sine of geomagnetic longitude.
const mAbs = new Float32Array(N), mCos = new Float32Array(N), mSin = new Float32Array(N);
let cells;   // indices of the cells poleward of 30 degrees geomagnetic, the only ones the oval can reach
const toMag = (lat, lon) => {
  const a = lat * DEG, b = MAG_POLE.lat * DEG, l = (lon - MAG_POLE.lon) * DEG;
  const x = Math.cos(a) * Math.cos(l), y = Math.cos(a) * Math.sin(l), z = Math.sin(a);
  const xm = x * Math.sin(b) - z * Math.cos(b), zm = x * Math.cos(b) + z * Math.sin(b);
  return { lat: Math.asin(Math.max(-1, Math.min(1, zm))) / DEG, lon: Math.atan2(y, xm) };
};
{
  const list = [];
  for (let j = 0; j < 181; j++) for (let i = 0; i < 360; i++) {
    const k = j * 360 + i, m = toMag(j - 90, i);
    mAbs[k] = Math.abs(m.lat); mCos[k] = Math.cos(m.lon); mSin[k] = Math.sin(m.lon);
    if (mAbs[k] >= 30) list.push(k);
  }
  cells = Int32Array.from(list);
}

// Kp at any moment, interpolated between the middles of NOAA's 3-hour blocks.
function kpAt(date) {
  const t = +date, rows = kpForecast;
  if (!rows.length) return null;
  const mid = r => r.t.getTime() + 1.5 * HOUR;
  if (t <= mid(rows[0])) return rows[0].kp;
  for (let i = 1; i < rows.length; i++) {
    const b = mid(rows[i]);
    if (t <= b) { const a = mid(rows[i - 1]); return rows[i - 1].kp + (rows[i].kp - rows[i - 1].kp) * (t - a) / (b - a); }
  }
  return rows[rows.length - 1].kp;
}

// Percent chance overhead for every cell at one moment, from Kp alone.
// Equatorward edge at magnetic midnight follows the page's visibility rule (66.5 degrees at Kp 0, 2.05 per step),
// pushed about 11 degrees poleward around magnetic noon and slightly equatorward after midnight, as OVATION shows.
// Calibrated against the live NOAA grid.
function modelGrid(date, out, kp) {
  out = out || new Float32Array(N);
  out.fill(0);
  if (kp == null) kp = kpAt(date);
  if (kp == null) return out;
  kp = Math.max(0, Math.min(9, kp));
  const s = subsolar(date instanceof Date ? date : new Date(date)), sm = toMag(s.lat, s.lon).lon;
  // magnetic local time angle = geomagnetic longitude - subsolar geomagnetic longitude + 180 degrees
  const d1 = Math.PI - sm - 45 * DEG, c1 = Math.cos(d1), s1 = Math.sin(d1);
  const d2 = Math.PI - sm - 30 * DEG, c2 = Math.cos(d2), s2 = Math.sin(d2);
  const e0 = 66.5 - 2.05 * kp - 1.9, w0 = 2.4 + 0.45 * kp;
  const peak = Math.min(100, 10 + 2.2 * kp + 0.8 * kp * kp);
  for (let n = 0; n < cells.length; n++) {
    const k = cells[n];
    const edge = e0 + 6.5 * (1 - (mCos[k] * c1 - mSin[k] * s1));
    const night = (1 + mCos[k] * c2 - mSin[k] * s2) / 2;          // 1 about 2 h after magnetic midnight, 0 near noon
    const w = w0 * (0.5 + 0.5 * night);
    const d = mAbs[k] - (edge + 1.9 * w);
    const x = d < 0 ? d / w : d / (1.3 * w);
    if (x * x > 9) continue;
    out[k] = peak * (0.45 + 0.55 * night * night * Math.sqrt(night)) * Math.exp(-x * x);
  }
  return out;
}
SHARED.scrubber = { modelGrid: (date, out) => modelGrid(date, out), kpAt };
if (/[?&]debug\b/.test(location.search)) window.__scrubber = { modelGrid, kpAt, grid, gridPixels, sunDir, geomagLat, sunElevation, isLive, get at() { return at; } };

// ---------- State ----------
const shown = new Float32Array(N);
let at = null;                 // selected time in ms, null when live
let pending;                   // a drag position waiting for the next frame (undefined when none)
let range = null;              // { a, b } in ms
let playing = false, stepClock = 0;
const liveSun = new THREE.Vector3(), keepSun = new THREE.Vector3();

function computeRange() {
  const rows = kpForecast;
  if (!rows.length) return null;
  const now = Date.now();
  const a = Math.min(now, Math.max(now - PAST, rows[0].t.getTime()));
  const b = Math.max(now, Math.min(now + FUTURE, rows[rows.length - 1].t.getTime() + 3 * HOUR));
  return b - a >= 6 * HOUR ? { a, b } : null;
}

function show(t) {
  const now = Date.now();
  if (t != null) {
    t = Math.max(range ? range.a : t, Math.min(range ? range.b : t, t));
    if (Math.abs(t - now) < SNAP && !playing) t = null;
  }
  at = t;
  if (t == null) {
    if (!isLive()) setViewTime(null);
    showGrid(null);
  } else {
    modelGrid(t, shown);
    const gap = Math.abs(t - now);
    if (gap < BLEND && haveGrid) {
      const u = gap / BLEND, w = 1 - u * u * (3 - 2 * u);
      for (let k = 0; k < N; k++) shown[k] = w * grid[k] + (1 - w) * shown[k];
    }
    setViewTime(new Date(t));
    showGrid(shown);
  }
  draw();
}

// The place readings in the side panel stay live: the core judges daylight from the displayed sun,
// so redraw them once with the real sun whenever they have been drawn while scrubbing.
function keepPanelLive() {
  if (isLive() || !haveGrid) return;
  const s = subsolar(new Date());
  keepSun.copy(sunDir);
  liveSun.copy(toVec(s.lat, s.lon)).normalize();
  sunDir.copy(liveSun);
  try { renderPlaces(); } finally { sunDir.copy(keepSun); }
}

// ---------- Interface ----------
const el = (tag, cls, parent) => { const e = document.createElement(tag); if (cls) e.className = cls; if (parent) parent.append(e); return e; };
const root = el('div', 'scrub');
root.hidden = true;
const playBtn = el('button', 'scrub-play', root);
playBtn.type = 'button';
playBtn.setAttribute('aria-label', 'Play through time');
playBtn.innerHTML = '<svg width="12" height="14" viewBox="0 0 12 14" aria-hidden="true"><path class="i-play" d="M1.5 1.2v11.6a.6.6 0 0 0 .92.5l9-5.8a.6.6 0 0 0 0-1L2.42.7a.6.6 0 0 0-.92.5z" fill="currentColor"/><g class="i-pause" fill="currentColor"><rect x="1.5" y="1" width="3.2" height="12" rx="1"/><rect x="7.3" y="1" width="3.2" height="12" rx="1"/></g></svg>';
const when = el('div', 'scrub-when', root);
const whenLine = el('div', 'scrub-now', when);
const whenMain = el('b', '', whenLine);
const whenClock = el('span', '', whenLine);
const srcText = el('div', 'scrub-src', when);
const track = el('div', 'scrub-track', root);
const bars = el('div', 'scrub-bars', track);
const line = el('div', 'scrub-line', track);
const span = el('div', 'scrub-span', track);
const nowMark = el('div', 'scrub-mark', track);
const ticks = el('div', 'scrub-ticks', track);
const handle = el('div', 'scrub-handle', track);
handle.tabIndex = 0;
handle.setAttribute('role', 'slider');
handle.setAttribute('aria-label', 'Time shown on the globe');
const labels = el('div', 'scrub-days', track);
const nowBtn = el('button', 'scrub-back', root);
nowBtn.type = 'button';
nowBtn.textContent = 'Now';
nowBtn.tabIndex = -1;

const fDay = new Intl.DateTimeFormat([], { weekday: 'short', day: 'numeric', month: 'short' });
const fTime = new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' });
const fWeek = new Intl.DateTimeFormat([], { weekday: 'short' });
const pos = t => (t - range.a) / (range.b - range.a) * 100;
const rel = ms => {
  const m = Math.round(Math.abs(ms) / 60000);
  const txt = m < 60 ? m + ' min' : Math.round(m / 60) + ' h';
  return ms > 0 ? 'in ' + txt : txt + ' ago';
};

// Day ticks, labels and the Kp bars: rebuilt when the range or the data changes.
function layout() {
  if (!range) return;
  const tk = [], lb = [];
  const d = new Date(range.a); d.setHours(24, 0, 0, 0);
  let prev = range.a;
  for (;; d.setDate(d.getDate() + 1)) {
    const t = Math.min(d.getTime(), range.b);
    if (t < range.b) { const i = document.createElement('i'); i.style.left = pos(t) + '%'; tk.push(i); }
    // label each day segment that is long enough to read
    if (t - prev >= 9 * HOUR) {
      const s = document.createElement('span'), mid = new Date((prev + t) / 2);
      s.style.left = pos((prev + t) / 2) + '%';
      const wd = document.createElement('b'); wd.textContent = fWeek.format(mid);
      const dn = document.createElement('em'); dn.textContent = ' ' + mid.getDate();
      s.append(wd, dn);
      lb.push(s);
    }
    prev = t;
    if (t >= range.b) break;
  }
  ticks.replaceChildren(...tk);
  labels.replaceChildren(...lb);
  const now = Date.now();
  bars.replaceChildren(...kpForecast.filter(r => r.t.getTime() + 3 * HOUR > range.a && r.t.getTime() < range.b).map(r => {
    const s = document.createElement('i');
    const a = Math.max(range.a, r.t.getTime()), b = Math.min(range.b, r.t.getTime() + 3 * HOUR);
    s.style.left = pos(a) + '%';
    s.style.width = 'calc(' + (pos(b) - pos(a)) + '% - 1px)';
    s.style.height = Math.max(1, r.kp / 9 * 100) + '%';
    if (r.kp >= 4) s.className = 'hi';
    if (r.t.getTime() > now) s.classList.add('ahead');
    return s;
  }));
  handle.setAttribute('aria-valuemin', String(Math.round((range.a - now) / HOUR)));
  handle.setAttribute('aria-valuemax', String(Math.round((range.b - now) / HOUR)));
}

function draw() {
  if (!range) return;
  const now = Date.now(), t = at == null ? now : at, live = at == null;
  const pNow = pos(now), pT = pos(t);
  handle.style.left = pT + '%';
  nowMark.style.left = pNow + '%';
  span.style.left = Math.min(pNow, pT) + '%';
  span.style.width = Math.abs(pT - pNow) + '%';
  root.classList.toggle('is-live', live);
  root.classList.toggle('is-saved', live && !!snapshotAt);
  nowBtn.tabIndex = live ? -1 : 0;
  const d = new Date(t);
  const kp = kpAt(t);
  const source = live ? (snapshotAt ? 'Saved forecast' : 'Live forecast') : t > now ? 'Estimate from the Kp forecast' : 'Estimate from measured Kp';
  whenMain.textContent = live ? 'Now' : fWeek.format(d) + ' ' + d.getDate();
  whenClock.textContent = fTime.format(d);
  srcText.textContent = live ? source : 'Estimate' + (kp != null ? ', Kp ' + kp.toFixed(1) : '');
  srcText.title = live ? '' : source + '. NOAA only publishes the detailed oval for now.';
  handle.setAttribute('aria-valuenow', String(Math.round((t - now) / HOUR)));
  handle.setAttribute('aria-valuetext', (live ? 'Now' : fDay.format(d) + ', ' + fTime.format(d) + ', ' + rel(t - now)) + '. ' + source);
  playBtn.classList.toggle('on', playing);
  playBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play through time');
}

function setup() {
  range = computeRange();
  root.hidden = !range;
  if (!range) {
    playing = false; at = null;
    if (!isLive()) setViewTime(null);
    showGrid(null);
    return;
  }
  layout();
  show(at);
}

// ---------- Input ----------
const timeAtX = x => {
  const r = track.getBoundingClientRect();
  const t = range.a + Math.max(0, Math.min(1, (x - r.left) / r.width)) * (range.b - range.a);
  return Math.round(t / (15 * 60000)) * 15 * 60000;
};
let dragging = false;
track.addEventListener('pointerdown', e => {
  if (!range || e.button !== 0) return;
  e.preventDefault();
  stop();
  dragging = true;
  track.setPointerCapture(e.pointerId);
  root.classList.add('dragging');
  handle.focus({ preventScroll: true });
  pending = timeAtX(e.clientX);
});
track.addEventListener('pointermove', e => { if (dragging) pending = timeAtX(e.clientX); });
const endDrag = e => {
  if (!dragging) return;
  dragging = false;
  root.classList.remove('dragging');
  try { track.releasePointerCapture(e.pointerId); } catch (err) {}
};
track.addEventListener('pointerup', endDrag);
track.addEventListener('pointercancel', endDrag);

handle.addEventListener('keydown', e => {
  if (!range) return;
  const now = Date.now(), t = at == null ? now : at;
  let next;
  if (e.key === 'ArrowRight' || e.key === 'ArrowUp') next = t + HOUR;
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next = t - HOUR;
  else if (e.key === 'PageUp') next = t + 6 * HOUR;
  else if (e.key === 'PageDown') next = t - 6 * HOUR;
  else if (e.key === 'Home') next = range.a;
  else if (e.key === 'End') next = range.b;
  else if (e.key === 'Escape' && at != null) next = null;
  else return;
  e.preventDefault();
  stop();
  show(next);
});

function stop() { if (playing) { playing = false; draw(); } }
// Act on the press itself, not the click that follows it: on a phone a click can be held up or lost while the globe is busy drawing.
function onPress(btn, fn) {
  let pressed = 0;
  btn.addEventListener('pointerdown', e => { if (e.button) return; pressed = performance.now(); fn(); });
  btn.addEventListener('click', () => { if (performance.now() - pressed < 700) return; fn(); });
}
onPress(playBtn, () => {
  if (!range) return;
  if (playing) { playing = false; if (at != null && Math.abs(at - Date.now()) < SNAP) show(null); else draw(); return; }
  // From the end, start over from the beginning; otherwise carry on from where the handle is.
  if (at != null && at >= range.b - HOUR) at = range.a;
  playing = true;
  stepClock = 0;
  show(at == null ? Date.now() : at);
});
onPress(nowBtn, () => { stop(); show(null); });

HOOKS.frame.push((seconds, dt) => {
  if (pending !== undefined) { const t = pending; pending = undefined; show(t); return; }
  if (!playing || !range) return;
  let t = at == null ? Date.now() : at;
  if (reducedMotion) {
    // jump three hours at a time instead of sliding
    stepClock += dt;
    if (stepClock < 0.35) return;
    stepClock = 0;
    t += 3 * HOUR;
  } else t += Math.min(dt, 0.25) * (range.b - range.a) / PLAY_SECONDS;
  if (t >= range.b) { t = range.b; playing = false; }
  show(t);
});

HOOKS.ready.push(() => { $('slot-bottom').append(root); setup(); });
// After every refresh: rebuild the timeline, and when live make sure the globe shows the new live grid.
HOOKS.data.push(() => {
  if (!root.isConnected) return;
  setup();
  keepPanelLive();
});
HOOKS.minute.push(() => {
  if (!range) return;
  range = computeRange() || range;
  layout();
  if (at != null) show(at); else draw();
  keepPanelLive();
});
HOOKS.place.push(() => keepPanelLive());
