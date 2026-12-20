import * as THREE from 'three';
import { $, HOOKS, SHARED, camera, scene, selected, sunDir, toVec, viewTime, zoned } from '../core.js';

// Moon and sun. A bright moon washes out faint aurora, so the page shows the moon's phase, where it is
// and when it is up, and draws it (and a soft sun glare) on the globe. Everything is worked out here
// from orbital formulas; nothing is fetched.

// ---- astronomy (plain functions with no page dependencies) ----
const MR = Math.PI / 180;
const fixDeg = a => ((a % 360) + 360) % 360;
// Main periodic terms of the lunar theory in Meeus, Astronomical Algorithms, chapter 47.
// Columns: D, M, M', F, longitude (1e-6 deg), distance (m).
const MOON_LR = [
  [0, 0, 1, 0, 6288774, -20905355], [2, 0, -1, 0, 1274027, -3699111], [2, 0, 0, 0, 658314, -2955968],
  [0, 0, 2, 0, 213618, -569925], [0, 1, 0, 0, -185116, 48888], [0, 0, 0, 2, -114332, -3149],
  [2, 0, -2, 0, 58793, 246158], [2, -1, -1, 0, 57066, -152138], [2, 0, 1, 0, 53322, -170733],
  [2, -1, 0, 0, 45758, -204586], [0, 1, -1, 0, -40923, -129620], [1, 0, 0, 0, -34720, 108743],
  [0, 1, 1, 0, -30383, 104755], [2, 0, 0, -2, 15327, 10321], [0, 0, 1, 2, -12528, 0],
  [0, 0, 1, -2, 10980, 79661], [4, 0, -1, 0, 10675, -34782], [0, 0, 3, 0, 10034, -23210],
  [4, 0, -2, 0, 8548, -21636], [2, 1, -1, 0, -7888, 24208], [2, 1, 0, 0, -6766, 30824],
  [1, 0, -1, 0, -5163, -8379], [1, 1, 0, 0, 4987, -16675], [2, -1, 1, 0, 4036, -12831],
  [2, 0, 2, 0, 3994, -10445], [4, 0, 0, 0, 3861, -11650], [2, 0, -3, 0, 3665, 14403],
  [0, 1, -2, 0, -2689, -7003], [2, 0, -1, 2, -2602, 0], [2, -1, -2, 0, 2390, 10056],
  [1, 0, 1, 0, -2348, 6322], [2, -2, 0, 0, 2236, -9884], [0, 1, 2, 0, -2120, 5751],
  [0, 2, 0, 0, -2069, 0], [2, -2, -1, 0, 2048, -4950], [2, 0, 1, -2, -1773, 4130],
  [2, 0, 0, 2, -1595, 0], [4, -1, -1, 0, 1215, -3958], [0, 0, 2, 2, -1110, 0],
];
// Columns: D, M, M', F, latitude (1e-6 deg).
const MOON_B = [
  [0, 0, 0, 1, 5128122], [0, 0, 1, 1, 280602], [0, 0, 1, -1, 277693], [2, 0, 0, -1, 173237],
  [2, 0, -1, 1, 55413], [2, 0, -1, -1, 46271], [2, 0, 0, 1, 32573], [0, 0, 2, 1, 17198],
  [2, 0, 1, -1, 9266], [0, 0, 2, -1, 8822], [2, -1, 0, -1, 8216], [2, 0, -2, -1, 4324],
  [2, 0, 1, 1, 4200], [2, 1, 0, -1, -3359], [2, -1, -1, 1, 2463], [2, -1, 0, 1, 2211],
  [2, -1, -1, -1, 2065], [0, 1, -1, -1, -1870], [4, 0, -1, -1, 1828], [0, 1, 0, 1, -1794],
  [0, 0, 0, 3, -1749], [0, 1, -1, 1, -1565], [1, 0, 0, 1, -1491], [0, 1, 1, 1, -1475],
  [0, 1, 1, -1, -1410], [0, 1, 0, -1, -1344], [1, 0, 0, -1, -1335], [0, 0, 3, 1, 1107],
];
const AU_KM = 149597870.7, EARTH_KM = 6378.14;
// Moon and sun for one moment: equatorial coordinates, distance and the lit fraction.
let astroCacheT = NaN, astroCache = null;
function astro(ms) {
  if (ms === astroCacheT) return astroCache;
  const d = ms / 86400000 - 10957.5, T = d / 36525;     // days and centuries from J2000
  const Lp = 218.3164477 + 481267.88123421 * T;
  const D = (297.8501921 + 445267.1114034 * T) * MR;
  const M = (357.5291092 + 35999.0502909 * T) * MR;
  const Mp = (134.9633964 + 477198.8675055 * T) * MR;
  const F = (93.2720950 + 483202.0175233 * T) * MR;
  const E = 1 - 0.002516 * T;
  let sl = 0, sr = 0, sb = 0;
  for (const [a, b, c, f, l, r] of MOON_LR) {
    const arg = a * D + b * M + c * Mp + f * F, e = b ? (b === 1 || b === -1 ? E : E * E) : 1;
    sl += l * e * Math.sin(arg); sr += r * e * Math.cos(arg);
  }
  for (const [a, b, c, f, l] of MOON_B) {
    const e = b ? (b === 1 || b === -1 ? E : E * E) : 1;
    sb += l * e * Math.sin(a * D + b * M + c * Mp + f * F);
  }
  const A1 = (119.75 + 131.849 * T) * MR, A2 = (53.09 + 479264.29 * T) * MR, A3 = (313.45 + 481266.484 * T) * MR;
  sl += 3958 * Math.sin(A1) + 1962 * Math.sin(Lp * MR - F) + 318 * Math.sin(A2);
  sb += -2235 * Math.sin(Lp * MR) + 382 * Math.sin(A3) + 175 * Math.sin(A1 - F) + 175 * Math.sin(A1 + F)
    + 127 * Math.sin(Lp * MR - Mp) - 115 * Math.sin(Lp * MR + Mp);
  // Nutation in longitude (largest two terms), applied to both bodies.
  const om = (125.04452 - 1934.136261 * T) * MR;
  const dpsi = -0.004778 * Math.sin(om) - 0.000367 * Math.sin(2 * (280.4665 + 36000.7698 * T) * MR);
  const mLon = fixDeg(Lp + sl / 1e6 + dpsi), mLat = sb / 1e6, mDist = 385000.56 + sr / 1000;
  // Sun, Meeus chapter 25 (low accuracy, about 0.01 deg), with aberration.
  const sM = (357.52911 + 35999.05029 * T) * MR;
  const C = (1.914602 - 0.004817 * T) * Math.sin(sM) + (0.019993 - 0.000101 * T) * Math.sin(2 * sM) + 0.000289 * Math.sin(3 * sM);
  const sLon = fixDeg(280.46646 + 36000.76983 * T + C - 0.00569 + dpsi);
  const ecc = 0.016708634 - 0.000042037 * T, v = sM + C * MR;
  const sDist = 1.000001018 * (1 - ecc * ecc) / (1 + ecc * Math.cos(v)) * AU_KM;
  const eps = (23.439291 - 0.0130042 * T + 0.00256 * Math.cos(om)) * MR;
  const toEq = (lon, lat) => {
    const l = lon * MR, b = lat * MR;
    return {
      ra: fixDeg(Math.atan2(Math.sin(l) * Math.cos(eps) - Math.tan(b) * Math.sin(eps), Math.cos(l)) / MR),
      dec: Math.asin(Math.sin(b) * Math.cos(eps) + Math.cos(b) * Math.sin(eps) * Math.sin(l)) / MR,
    };
  };
  const m = toEq(mLon, mLat), s = toEq(sLon, 0);
  // Phase angle from the elongation (Meeus chapter 48).
  const psi = Math.acos(Math.cos(mLat * MR) * Math.cos((mLon - sLon) * MR));
  const i = Math.atan2(sDist * Math.sin(psi), mDist - sDist * Math.cos(psi));
  const gmst = fixDeg((18.697374558 + 24.06570982441908 * d) * 15);
  astroCacheT = ms;
  astroCache = {
    mRa: m.ra, mDec: m.dec, mDist, sRa: s.ra, sDec: s.dec, sDist, gmst,
    illum: (1 + Math.cos(i)) / 2, mLon, sLon, waxing: fixDeg(mLon - sLon) < 180, elong: psi / MR,
  };
  return astroCache;
}
const wrap180 = a => { a = fixDeg(a); return a > 180 ? a - 360 : a; };
// Point on Earth with the moon overhead (geocentric).
function moonSub(ms) { const a = astro(ms); return { lat: a.mDec, lon: wrap180(a.mRa - a.gmst) }; }
// Altitude and azimuth (clockwise from north) of a body seen from a place, with parallax, no refraction.
function horizon(lat, lon, dec, gha, dist) {
  const p = lat * MR, dd = dec * MR, h = (gha + lon) * MR;   // h: local hour angle
  // Body in a frame where z is up, x north, y east (a spherical Earth of equatorial radius).
  const cx = Math.cos(dd) * Math.cos(h), cy = -Math.cos(dd) * Math.sin(h), cz = Math.sin(dd);
  let up = cx * Math.cos(p) + cz * Math.sin(p), north = -cx * Math.sin(p) + cz * Math.cos(p), east = cy;
  const k = dist / EARTH_KM;
  up = up * k - 1; north *= k; east *= k;
  const n = Math.hypot(up, north, east);
  return { alt: Math.asin(up / n) / MR, az: fixDeg(Math.atan2(east, north) / MR) };
}
function moonAltAz(lat, lon, ms) { const a = astro(ms); return horizon(lat, lon, a.mDec, a.gmst - a.mRa, a.mDist); }
function sunAltAz(lat, lon, ms) { const a = astro(ms); return horizon(lat, lon, a.sDec, a.gmst - a.sRa, a.sDist); }
function phaseName(illum, waxing) {
  if (illum < 0.02) return 'New moon';
  if (illum > 0.98) return 'Full moon';
  if (Math.abs(illum - 0.5) < 0.04) return waxing ? 'First quarter' : 'Last quarter';
  return (waxing ? 'Waxing ' : 'Waning ') + (illum < 0.5 ? 'crescent' : 'gibbous');
}
function moonPhase(ms) { const a = astro(ms); return { illum: a.illum, name: phaseName(a.illum, a.waxing), waxing: a.waxing }; }
// Which way the lit edge faces in the sky: degrees clockwise from straight up, for someone facing the moon.
function limbAngle(lat, lon, ms) {
  const m = moonAltAz(lat, lon, ms), s = sunAltAz(lat, lon, ms);
  const a1 = m.alt * MR, a2 = s.alt * MR, dz = (s.az - m.az) * MR;
  return Math.atan2(Math.sin(dz) * Math.cos(a2), Math.cos(a1) * Math.sin(a2) - Math.sin(a1) * Math.cos(a2) * Math.cos(dz)) / MR;
}
// Moonrise threshold: centre of the disc 0.83 deg below the horizon (refraction plus semi-diameter).
const RISE_ALT = -0.833, DARK_SUN = -10, STEP_MS = 10 * 60000;
// Times in [from, to] when f(t) crosses zero, found on a coarse grid then narrowed to about a minute.
function crossings(f, from, to) {
  const out = []; let t0 = from, v0 = f(t0);
  for (let t = from + STEP_MS; t <= to; t += STEP_MS) {
    const v = f(t);
    if ((v0 < 0) !== (v < 0)) {
      let a = t0, b = t, va = v0;
      while (b - a > 45000) { const m = (a + b) / 2, vm = f(m); if ((vm < 0) === (va < 0)) { a = m; va = vm; } else b = m; }
      out.push({ t: (a + b) / 2, up: v >= 0 });
    }
    t0 = t; v0 = v;
  }
  return out;
}
// The coming night at a place (sun below -10 deg, as the sighting forecast uses), and the moon over it.
function moonNight(lat, lon, now) {
  const sun = t => sunAltAz(lat, lon, t).alt - DARK_SUN;
  const sx = crossings(sun, now, now + 36 * 3600000);
  let start, end, dark = true;
  if (sun(now) < 0) { start = now; const e = sx.find(c => c.up); end = e ? e.t : now + 24 * 3600000; }
  else {
    const s = sx.find(c => !c.up);
    if (s) { start = s.t; const e = sx.find(c => c.up && c.t > s.t); end = e ? e.t : start + 24 * 3600000; }
    else { dark = false; start = now; end = now + 24 * 3600000; }       // midnight sun
  }
  const moon = t => moonAltAz(lat, lon, t).alt - RISE_ALT;
  const lo = Math.min(start, now) - 20 * 3600000, hi = end + 20 * 3600000;
  const mx = crossings(moon, lo, hi);
  // Spans when the moon is up, with rise or set left null when it lies outside the search.
  const spans = []; let cur = moon(lo) >= 0 ? { rise: null, set: null } : null;
  for (const c of mx) {
    if (c.up) cur = { rise: c.t, set: null };
    else if (cur) { cur.set = c.t; spans.push(cur); cur = null; }
  }
  if (cur) spans.push(cur);
  const over = spans.filter(s => (s.rise == null || s.rise < end) && (s.set == null || s.set > start));
  // Moon-up time inside the dark hours, and the phase in the middle of the night.
  let upMs = 0;
  for (const s of over) upMs += Math.min(end, s.set == null ? end : s.set) - Math.max(start, s.rise == null ? start : s.rise);
  return { dark, start, end, spans: over, upMs, mid: (start + end) / 2 };
}
// ---- end astronomy ----

// ---- shared with other features ----
const msOf = d => d instanceof Date ? d.getTime() : +d;
SHARED.moon = {
  phase: date => moonPhase(msOf(date)),
  altAz: (lat, lon, date) => moonAltAz(lat, lon, msOf(date)),
  dir: date => { const s = moonSub(msOf(date)); return toVec(s.lat, s.lon).normalize(); },
  subpoint: date => moonSub(msOf(date)),
};

// ---- on the globe: a small moon a fixed way out, and a soft glare toward the sun ----
const MOON_DIST = 10, MOON_R = 0.11, SUN_DIST = 70;
function moonTexture() {
  // Pale grey with soft darker seas roughly where the near-side maria are, so it reads as the moon.
  const W = 256, H = 128, c = document.createElement('canvas');
  c.width = W; c.height = H;
  const g = c.getContext('2d'), img = g.createImageData(W, H);
  // [selenographic longitude, latitude, radius in degrees]; the near side is centred at u = 0.25.
  const seas = [[-55, 10, 28], [-30, 26, 14], [-18, 34, 17], [20, 26, 12], [30, 5, 14], [50, -6, 10], [60, 17, 7],
    [-18, -18, 14], [-10, 57, 9], [15, 57, 8], [-40, 50, 8], [5, 14, 9], [34, -15, 7], [-38, -6, 12]]
    .map(([lo, la, r]) => [Math.cos(la * MR) * Math.cos(lo * MR), Math.sin(la * MR), Math.cos(la * MR) * Math.sin(lo * MR), r * MR]);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const la = (0.5 - (y + 0.5) / H) * Math.PI, lo = ((x + 0.5) / W - 0.25) * 2 * Math.PI;
    const px = Math.cos(la) * Math.cos(lo), py = Math.sin(la), pz = Math.cos(la) * Math.sin(lo);
    let sea = 0;
    for (const [sx, sy, sz, r] of seas) {
      const d = Math.acos(Math.max(-1, Math.min(1, px * sx + py * sy + pz * sz))) / r;
      sea += Math.exp(-d * d * 1.3);
    }
    const grain = Math.sin(x * 1.7 + y * 2.3) * Math.sin(x * 0.53 - y * 1.1) * 4;
    const v = 214 - 80 * Math.min(1, sea) + grain;
    const k = (y * W + x) * 4;
    img.data[k] = v; img.data[k + 1] = v * 0.985; img.data[k + 2] = v * 0.95; img.data[k + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
const moonMesh = new THREE.Mesh(
  new THREE.SphereGeometry(MOON_R, 48, 24),
  new THREE.ShaderMaterial({
    uniforms: { sunDir: { value: sunDir }, map: { value: moonTexture() } },
    vertexShader: `varying vec3 vN; varying vec2 vUv;
      void main(){ vUv = uv; vN = normalize(mat3(modelMatrix) * normal); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    // The real moon is nearly as bright at its edge as at its centre, so the falloff is gentle.
    // Kept dim enough that the bloom pass leaves it alone.
    fragmentShader: `uniform vec3 sunDir; uniform sampler2D map; varying vec3 vN; varying vec2 vUv;
      void main(){
        float l = dot(normalize(vN), sunDir);
        float lit = smoothstep(-0.03, 0.08, l) * (0.62 + 0.38 * clamp(l, 0.0, 1.0));
        vec3 alb = texture2D(map, vUv).rgb;
        vec3 col = alb * vec3(0.6, 0.585, 0.55) * lit + alb * vec3(0.004, 0.005, 0.008);
        gl_FragColor = vec4(col, 1.0);
      }`,
  })
);
moonMesh.name = 'moon';
scene.add(moonMesh);

// Drawn in a shader rather than from a texture so the faint outer glow has no banding.
const sunGlare = new THREE.Mesh(
  new THREE.PlaneGeometry(1, 1),
  new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: `varying vec2 vUv;
      void main(){
        float r = length(vUv - 0.5) * 2.0;
        // a small bright core, a soft halo, and a very wide faint wash
        float v = 0.8 * exp(-pow(r / 0.035, 2.0)) + 0.2 * exp(-r / 0.1) + 0.05 * exp(-r / 0.38);
        v *= max(0.0, 1.0 - r * r);
        float n = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
        gl_FragColor = vec4(vec3(1.0, 0.91, 0.78) * v + (n - 0.5) / 255.0, 1.0);
      }`,
  })
);
sunGlare.name = 'sunGlare';
sunGlare.scale.setScalar(26);
scene.add(sunGlare);

function placeMoon(date) {
  const s = moonSub(msOf(date));
  moonMesh.position.copy(toVec(s.lat, s.lon, MOON_DIST));
  moonMesh.lookAt(0, 0, 0);          // keep the familiar face toward Earth
}
placeMoon(viewTime());
HOOKS.frame.push(() => {
  sunGlare.position.copy(sunDir).multiplyScalar(SUN_DIST);
  sunGlare.quaternion.copy(camera.quaternion);
  // Same apparent size wherever the camera is.
  moonMesh.scale.setScalar(Math.max(0.2, camera.position.distanceTo(moonMesh.position) / MOON_DIST));
});

// ---- the moon line in the place spotlight ----
const SVGNS = 'http://www.w3.org/2000/svg';
const moonEl = document.createElement('div');
moonEl.className = 'moonline';
moonEl.hidden = true;
moonEl.title = 'Worked out from orbital formulas for this place. Times are good to a few minutes.';
const glyph = document.createElementNS(SVGNS, 'svg');
glyph.setAttribute('class', 'moon-glyph'); glyph.setAttribute('viewBox', '-16 -16 32 32'); glyph.setAttribute('aria-hidden', 'true');
const glyphDisc = document.createElementNS(SVGNS, 'circle');
glyphDisc.setAttribute('r', '14'); glyphDisc.setAttribute('class', 'moon-dark');
const glyphLit = document.createElementNS(SVGNS, 'path');
glyphLit.setAttribute('class', 'moon-lit');
glyph.append(glyphDisc, glyphLit);
const moonText = document.createElement('div');
const moonHead = document.createElement('strong');
const moonTimes = document.createElement('span');
const moonWarn = document.createElement('span');
moonWarn.className = 'moon-warn';
moonText.append(moonHead, moonTimes, moonWarn);
moonEl.append(glyph, moonText);
$('slot-spot').append(moonEl);

function drawGlyph(illum, angle) {
  // Lit part in a frame where the lit edge points along +x, then turned to face the sun.
  const r = 14, pts = [];
  for (let i = 0; i <= 24; i++) { const t = -Math.PI / 2 + Math.PI * i / 24; pts.push([r * Math.cos(t), r * Math.sin(t)]); }
  for (let i = 0; i <= 24; i++) { const t = Math.PI / 2 - Math.PI * i / 24; pts.push([r * (1 - 2 * illum) * Math.cos(t), r * Math.sin(t)]); }
  glyphLit.setAttribute('d', 'M' + pts.map(p => p[0].toFixed(2) + ' ' + p[1].toFixed(2)).join('L') + 'Z');
  glyphLit.setAttribute('transform', 'rotate(' + (angle - 90).toFixed(1) + ')');
}
function upText(n, fmt, now) {
  if (!n.spans.length) return n.dark ? 'Below the horizon all night.' : 'Below the horizon for the next day.';
  const whole = n.spans.length === 1 && (n.spans[0].rise == null || n.spans[0].rise <= n.start) && (n.spans[0].set == null || n.spans[0].set >= n.end);
  if (whole && n.dark) return n.start <= now ? 'Up for the rest of the night.' : 'Up all night.';
  // Times more than 20 hours off also get their day, so a time tomorrow afternoon is not misread.
  const at = t => fmt.time.format(t) + (t - now > 20 * 3600000 ? ' on ' + fmt.day.format(t) : '');
  const one = s => s.rise == null || s.rise <= now
    ? (s.set == null ? 'Up all day' : 'Up until ' + at(s.set))
    : s.set == null ? 'Rises ' + at(s.rise) + ' and stays up' : 'Up from ' + at(s.rise) + ' to ' + at(s.set);
  const parts = n.spans.slice(0, 2).map(one);
  return parts[0] + (parts[1] ? ', and again ' + parts[1].charAt(0).toLowerCase() + parts[1].slice(1) : '') + '.';
}
function warnText(n, illum, fmt) {
  if (!n.dark || illum < 0.5 || n.upMs < 3600000) return '';
  const len = n.end - n.start;
  if (n.upMs >= 0.75 * len) return 'Bright moon tonight: faint aurora will be harder to see.';
  const s = n.spans[0];
  if (s.rise != null && s.rise > n.start) return 'Bright moon from ' + fmt.time.format(s.rise) + ', so the evening is the darker part of the night.';
  if (s.set != null && s.set < n.end) return 'Bright moon until ' + fmt.time.format(s.set) + '. Faint aurora is easier to see after it sets.';
  return 'Bright moon tonight: faint aurora will be harder to see.';
}
function renderMoon() {
  if (!selected) { moonEl.hidden = true; return; }
  const now = viewTime().getTime(), { lat, lon } = selected, fmt = zoned(selected.tz);
  const n = moonNight(lat, lon, now);
  const ph = moonPhase(n.dark ? Math.max(now, n.mid) : now);
  const pct = Math.round(ph.illum * 100);
  drawGlyph(ph.illum, limbAngle(lat, lon, now));
  moonHead.textContent = ph.name + ', ' + pct + '% lit';
  moonTimes.textContent = (n.dark ? '' : 'No dark hours here now. ') + upText(n, fmt, now);
  moonWarn.textContent = warnText(n, ph.illum, fmt);
  moonWarn.hidden = !moonWarn.textContent;
  moonEl.hidden = false;
}

HOOKS.place.push(renderMoon);
HOOKS.minute.push(renderMoon);
HOOKS.time.push(date => { placeMoon(date); renderMoon(); });

// ---- a short moon note under each viewing window ----
HOOKS.windowNote.push((w, place) => {
  const step = 15 * 60000, moon = t => moonAltAz(place.lat, place.lon, t).alt - RISE_ALT;
  let up = 0, total = 0;
  for (let t = w.start; t <= w.end; t += step) { total++; if (moon(t) >= 0) up++; }
  const illum = astro((w.start + w.end) / 2).illum, pct = Math.round(illum * 100), frac = up / total;
  if (illum < 0.1) return 'Dark of the moon';
  if (illum < 0.5) return null;
  if (frac === 0) return 'Moon below the horizon';
  if (frac >= 0.7) return 'Moon ' + pct + '% lit and up';
  const c = crossings(moon, w.start, w.end)[0];
  if (!c) return 'Moon ' + pct + '% lit and up for part of it';
  return 'Moon ' + pct + '% lit, ' + (c.up ? 'rises ' : 'sets ') + zoned(place.tz).time.format(c.t);
});
