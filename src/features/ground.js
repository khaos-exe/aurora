import * as THREE from 'three';
import { $, DEG, HOOKS, SHARED, canvas, geomagLat, grid, haveGrid, isLive, reducedMotion, selected, shownGrid, snapshotAt, subsolar, sunElevation, viewTime, zoned } from '../core.js';

// ---------- View from the ground ----------
// A full-window sky panorama for the selected place. The aurora is placed by geometry:
// for every view direction we follow the line of sight up through the 100 to 300 km band
// where the light is emitted, look up the forecast under each step and add it up.
// That field is worked out into a small buffer only when the inputs change; the sky,
// stars, rays and motion are drawn on top of it each frame by one shader.
const GV = {
  open: false, ok: true, dirty: true, guidesDirty: true, lastCalc: 0,
  az: 0, elOff: 0, degPx: 0.1, groundPx: 200, W: 0, H: 0,
  sunEl: 0, sunAz: 0, moon: null, info: null, cloudToken: 0, cloud: null,
  renderer: null, mat: null, scene: null, cam: null, returnFocus: null,
};
const GV_FW = 360, GV_FH = 91;                       // 1 degree of azimuth x 1 degree of elevation (0 to 90)
const gvLow = new Float32Array(GV_FW * GV_FH);
const gvHigh = new Float32Array(GV_FW * GV_FH);
const gvMaxP = new Float32Array(GV_FW * GV_FH);
const gvBytes = new Uint8Array(GV_FW * GV_FH * 4);
const GV_R = 6371;
const GV_WORDS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];
const GV_LABELS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const gvWord = az => GV_WORDS[Math.round((((az % 360) + 360) % 360) / 45) % 8];
const gvWrap = d => ((d % 360) + 540) % 360 - 180;

// ---- DOM ----
const gvBtn = document.createElement('button');
gvBtn.type = 'button'; gvBtn.className = 'gv-open'; gvBtn.hidden = true;
gvBtn.innerHTML = '<svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><path d="M2.5 15.5h15" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M5 15.5a5 5 0 0 1 10 0" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M10 3.2v2.2M4.4 5.9l1.5 1.5M15.6 5.9l-1.5 1.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
const gvBtnText = document.createElement('span'); gvBtnText.textContent = 'View from the ground';
gvBtn.append(gvBtnText);
$('slot-actions').append(gvBtn);

const gvRoot = document.createElement('div');
gvRoot.className = 'gv'; gvRoot.hidden = true;
gvRoot.setAttribute('role', 'dialog'); gvRoot.setAttribute('aria-modal', 'true'); gvRoot.setAttribute('aria-labelledby', 'gvTitle');
const gvSky = document.createElement('canvas'); gvSky.className = 'gv-sky';
const gvGuides = document.createElement('canvas'); gvGuides.className = 'gv-guides'; gvGuides.setAttribute('aria-hidden', 'true');
const gvHead = document.createElement('header'); gvHead.className = 'gv-head';
const gvHeadText = document.createElement('div');
const gvEyebrow = document.createElement('div'); gvEyebrow.className = 'gv-eyebrow'; gvEyebrow.textContent = 'View from the ground';
const gvTitle = document.createElement('div'); gvTitle.className = 'gv-name'; gvTitle.id = 'gvTitle';
const gvMeta = document.createElement('div'); gvMeta.className = 'gv-meta';
gvHeadText.append(gvEyebrow, gvTitle, gvMeta);
const gvClose = document.createElement('button'); gvClose.type = 'button'; gvClose.className = 'gv-close';
gvClose.setAttribute('aria-label', 'Close the view from the ground');
gvClose.innerHTML = '<span>Close</span><i aria-hidden="true"><svg width="12" height="12" viewBox="0 0 12 12"><path d="M1.5 1.5l9 9M10.5 1.5l-9 9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></i>';
gvHead.append(gvHeadText, gvClose);
const gvFoot = document.createElement('div'); gvFoot.className = 'gv-foot';
const gvSummary = document.createElement('p'); gvSummary.className = 'gv-summary'; gvSummary.setAttribute('aria-live', 'polite');
const gvFine = document.createElement('p'); gvFine.className = 'gv-fine';
gvFoot.append(gvSummary, gvFine);
gvRoot.append(gvSky, gvGuides, gvHead, gvFoot);
$('slot-overlay').append(gvRoot);

// ---- Sky shader ----
function gvBuild() {
  try {
    const r = new THREE.WebGLRenderer({ canvas: gvSky, antialias: false, alpha: false, powerPreference: 'high-performance' });
    r.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    const tex = new THREE.DataTexture(gvBytes, GV_FW, GV_FH, THREE.RGBAFormat);
    tex.magFilter = tex.minFilter = THREE.LinearFilter;
    tex.wrapS = THREE.RepeatWrapping; tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.needsUpdate = true;
    const U = {
      field: { value: tex }, res: { value: new THREE.Vector2(1, 1) }, degPx: { value: 0.1 },
      cAz: { value: 0 }, cEl: { value: 0 }, time: { value: 0 },
      sunEl: { value: -30 }, sunAz: { value: 0 }, auroraVis: { value: 1 }, starVis: { value: 1 },
      moon: { value: new THREE.Vector4(0, -90, 0, 0) }, seed: { value: 0 },
    };
    const mat = new THREE.ShaderMaterial({
      uniforms: U, depthTest: false, depthWrite: false,
      vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: `precision highp float;
        uniform sampler2D field; uniform vec2 res; uniform float degPx, cAz, cEl, time, sunEl, sunAz, auroraVis, starVis, seed;
        uniform vec4 moon;   // az, alt, illuminated fraction, on
        varying vec2 vUv;
        const float D = 0.01745329;
        float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        float noise(vec2 p){ vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
          return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y); }
        // noise that wraps cleanly all the way round the horizon
        vec2 circ(float az, float r){ return vec2(cos(az * D), sin(az * D)) * r; }
        vec3 dirOf(float az, float el){ return vec3(sin(az * D) * cos(el * D), cos(az * D) * cos(el * D), sin(el * D)); }
        void main(){
          vec2 px = vUv * res;
          float az = cAz + (px.x - res.x * 0.5) * degPx;
          float el = cEl + (px.y - res.y * 0.5) * degPx;
          float e = clamp(el, 0.0, 90.0);
          float hor = exp(-e / 13.0);
          // sky by sun elevation: night, twilight, day
          float tw = smoothstep(-18.0, -1.0, sunEl), dy = smoothstep(-3.0, 8.0, sunEl);
          vec3 night = mix(vec3(0.005, 0.008, 0.018), vec3(0.020, 0.028, 0.045), hor);
          vec3 twi = mix(vec3(0.05, 0.08, 0.17), vec3(0.36, 0.33, 0.40), hor);
          vec3 day = mix(vec3(0.22, 0.38, 0.60), vec3(0.56, 0.65, 0.76), pow(hor, 0.7));
          vec3 sky = mix(night, twi, tw * tw);
          sky = mix(sky, day, dy);
          float dAz = abs(mod(az - sunAz + 540.0, 360.0) - 180.0);
          sky += vec3(0.50, 0.24, 0.10) * exp(-dAz / 55.0) * exp(-e / 9.0) * smoothstep(-18.0, -2.0, sunEl) * (1.0 - 0.7 * dy) * 0.7;
          vec3 v = dirOf(az, el);
          float sunAng = acos(clamp(dot(v, dirOf(sunAz, sunEl)), -1.0, 1.0)) / D;
          sky += vec3(1.0, 0.94, 0.82) * (smoothstep(0.7, 0.45, sunAng) * 0.6 + exp(-sunAng / 10.0) * 0.16) * smoothstep(-1.0, 1.0, sunEl);
          // moonlight on the sky, then the moon itself
          float moonUp = moon.w * smoothstep(-1.0, 3.0, moon.y);
          sky += vec3(0.018, 0.028, 0.048) * moon.z * moonUp * (1.0 - dy);
          float moonAng = acos(clamp(dot(v, dirOf(moon.x, moon.y)), -1.0, 1.0)) / D;
          sky += vec3(0.6, 0.65, 0.75) * exp(-moonAng / 5.0) * 0.08 * moon.z * moon.w * (1.0 - dy);
          vec3 col = sky;
          // stars
          if (starVis > 0.0) {
            float cs = 0.55;
            vec2 q = vec2(mod(az, 360.0), el) / cs, cell = floor(q);
            float h = hash(cell + 3.1);
            if (h > 0.74) {
              vec2 o = vec2(hash(cell + 11.3), hash(cell + 27.7)) * 0.7 + 0.15;
              float dist = length((q - cell - o) * cs / degPx);
              float b = pow(hash(cell + 5.1), 9.0);
              float r = 0.45 + 1.4 * b;
              float tws = 0.85 + 0.15 * sin(time * (1.0 + 3.0 * hash(cell + 9.0)) + h * 40.0);
              float a = smoothstep(r + 0.7, r * 0.2, dist) * (0.08 + 1.3 * b) * tws;
              vec3 tint = mix(vec3(1.0, 0.86, 0.72), vec3(0.78, 0.86, 1.0), hash(cell + 17.0));
              col += tint * a * starVis * smoothstep(0.0, 14.0, el);
            }
          }
          // aurora from the precomputed field, with soft vertical rays that drift
          if (el > 0.0 && auroraVis > 0.0) {
            float sway = 1.3 * sin(time * 0.11 + el * 0.07) + 0.9 * sin(time * 0.07 + az * D * 3.0);
            float azS = az + sway;
            vec4 f = texture2D(field, vec2(mod(azS, 360.0) / 360.0, (e + 0.5) / 91.0));
            float lo = f.r * f.r * 4.0, hi = f.g * f.g * 4.0, pm = f.b;
            if (lo + hi > 0.0003) {
              float azR = azS + time * 0.5;
              float n1 = noise(circ(azR, 24.0) + vec2(el * 0.015, time * 0.05));
              float n2 = noise(circ(azR, 80.0) + vec2(el * 0.04, -time * 0.12));
              float rays = 0.6 * n1 + 0.4 * n2;
              rays = 0.18 + 1.5 * rays * rays;
              rays = mix(rays, 0.8, smoothstep(25.0, 75.0, el) * 0.55);   // overhead light is more diffuse
              // slow arcs and patches across the sky, so a broad forecast does not read as a flat wash
              float arcs = 0.45 + 0.85 * noise(circ(azR * 0.5 + 40.0, 2.5) + vec2(0.0, el * 0.09 + time * 0.015));
              float breathe = 0.9 + 0.1 * sin(time * 0.3 + n1 * 3.0);
              vec3 lowC = mix(vec3(0.02, 1.0, 0.22), vec3(0.6, 1.0, 0.09), smoothstep(0.3, 0.6, pm));
              lowC = mix(lowC, vec3(1.0, 0.13, 0.55), smoothstep(0.6, 1.0, pm));
              vec3 c = (lowC * lo + vec3(0.30, 0.06, 1.0) * hi * 0.55) * rays * arcs * breathe * 0.75;
              float L = max(max(c.r, c.g), max(c.b, 1e-4));
              col += c * (1.0 - exp(-L)) / L * auroraVis;
            }
          }
          // the moon disc, lit on the side facing the sun
          if (moon.w > 0.0 && moonAng < 1.6) {
            float dx = mod(az - moon.x + 540.0, 360.0) - 180.0; dx *= cos(moon.y * D);
            vec2 m = vec2(dx, el - moon.y) / 0.75;
            float rr = length(m);
            if (rr < 1.15) {
              float side = sin((sunAz - moon.x) * D) >= 0.0 ? 1.0 : -1.0;
              float edge = (1.0 - 2.0 * moon.z) * sqrt(max(0.0, 1.0 - m.y * m.y));
              float lit = smoothstep(edge - 0.08, edge + 0.08, m.x * side);
              vec3 mc = mix(vec3(0.05, 0.055, 0.07), vec3(0.93, 0.91, 0.84), lit);
              col = mix(col, max(col, mc), smoothstep(1.0, 0.94, rr));
            }
          }
          // horizon silhouette: low rolling hills
          float ridge = 0.35 + 1.7 * (0.65 * noise(circ(az, 4.0) + seed) + 0.35 * noise(circ(az, 14.0) + seed * 1.7)) + 0.25 * noise(circ(az, 90.0) + seed);
          vec3 ground = mix(vec3(0.010, 0.012, 0.018), vec3(0.003, 0.004, 0.007), smoothstep(0.0, 6.0, ridge - el));
          ground += vec3(0.012, 0.014, 0.016) * dy;
          ground += sky * 0.04 * exp(-max(ridge - el, 0.0) / 1.2);
          col = mix(ground, col, smoothstep(ridge - degPx * 0.8, ridge + degPx * 0.8, el));
          gl_FragColor = vec4(col, 1.0);
          #include <colorspace_fragment>
        }`,
    });
    const scene2 = new THREE.Scene();
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
    quad.frustumCulled = false;
    scene2.add(quad);
    GV.renderer = r; GV.mat = mat; GV.tex = tex; GV.scene = scene2; GV.cam = new THREE.Camera();
    return true;
  } catch (e) {
    console.warn('ground view unavailable', e);
    GV.ok = false; gvBtn.hidden = true;
    return false;
  }
}

// ---- Geometry: the aurora field seen from the observer ----
function gvSource() {
  // follow whatever the globe is showing (for example a modelled grid while scrubbing in time)
  try { if (shownGrid) return shownGrid; } catch (e) {}
  return grid;
}
function gvSample(src, lat, lon) {
  const y = Math.max(0, Math.min(180, lat + 90)), j0 = Math.min(179, Math.floor(y)), fy = y - j0;
  const x = ((lon % 360) + 360) % 360, i0 = Math.floor(x) % 360, i1 = (i0 + 1) % 360, fx = x - Math.floor(x);
  const a = src[j0 * 360 + i0], b = src[j0 * 360 + i1], c = src[(j0 + 1) * 360 + i0], d = src[(j0 + 1) * 360 + i1];
  return (a + (b - a) * fx) * (1 - fy) + (c + (d - c) * fx) * fy;
}
function gvComputeField(lat, lon) {
  const src = gvSource();
  const p = lat * DEG, l = lon * DEG, cp = Math.cos(p), sp = Math.sin(p), cl = Math.cos(l), sl = Math.sin(l);
  const up = [cp * cl, cp * sl, sp], east = [-sl, cl, 0], north = [-sp * cl, -sp * sl, cp];
  const STEPS = 18, NORM = 45;   // NORM: the low band seen straight up through a 100% cell adds up to about 1
  const sAt = (h, se) => -GV_R * se + Math.sqrt(GV_R * GV_R * se * se + h * h + 2 * GV_R * h);
  for (let ai = 0; ai < GV_FW; ai++) {
    const az = ai * DEG, sa = Math.sin(az), ca = Math.cos(az);
    const hx = east[0] * sa + north[0] * ca, hy = east[1] * sa + north[1] * ca, hz = east[2] * sa + north[2] * ca;
    for (let ei = 0; ei < GV_FH; ei++) {
      const el = Math.max(0.25, ei) * DEG, se = Math.sin(el), ce = Math.cos(el);
      const s0 = sAt(100, se), s1 = sAt(300, se), ds = (s1 - s0) / STEPS;
      let lo = 0, hi = 0, mp = 0;
      for (let k = 0; k < STEPS; k++) {
        const s = s0 + (k + 0.5) * ds, a = GV_R + s * se, b = s * ce;
        const X = a * up[0] + b * hx, Y = a * up[1] + b * hy, Z = a * up[2] + b * hz;
        const r = Math.sqrt(a * a + b * b), h = r - GV_R;
        const pr = gvSample(src, Math.asin(Z / r) / DEG, Math.atan2(Y, X) / DEG) / 100;
        if (pr <= 0.004) continue;
        const tl = (h - 118) / 38, th = (h - 225) / 60;
        lo += pr * Math.exp(-tl * tl) * ds;
        hi += pr * 0.4 * Math.exp(-th * th) * ds;
        if (pr > mp) mp = pr;
      }
      // light from near the horizon passes through much more air
      const elD = Math.max(0.25, ei);
      const airmass = 1 / (Math.sin(elD * DEG) + 0.50572 * Math.pow(elD + 6.07995, -1.6364));
      const ext = Math.exp(-0.06 * (airmass - 1));
      const k = ei * GV_FW + ai;
      gvLow[k] = lo / NORM * ext; gvHigh[k] = hi / NORM * ext; gvMaxP[k] = mp;
      gvBytes[k * 4] = Math.round(255 * Math.sqrt(Math.min(gvLow[k], 4) / 4));
      gvBytes[k * 4 + 1] = Math.round(255 * Math.sqrt(Math.min(gvHigh[k], 4) / 4));
      gvBytes[k * 4 + 2] = Math.round(255 * Math.min(1, mp));
      gvBytes[k * 4 + 3] = 255;
    }
  }
  if (GV.tex) GV.tex.needsUpdate = true;
}

// Where the light sits: brightest direction, how high its top reaches, how wide it spreads.
const GV_T = 0.025, GV_MIN_P = 0.04;
function gvAnalyse() {
  const tot = k => gvLow[k] + 0.6 * gvHigh[k];
  let best = -1, bestV = 0;
  const colMax = new Float32Array(GV_FW);
  for (let ei = 2; ei < GV_FH; ei++) for (let ai = 0; ai < GV_FW; ai++) {
    const k = ei * GV_FW + ai, v = gvMaxP[k] >= GV_MIN_P ? tot(k) : 0;
    if (v > colMax[ai]) colMax[ai] = v;
    if (v > bestV) { bestV = v; best = k; }
  }
  if (best < 0 || bestV < GV_T) return { visible: false };
  const peakAz = best % GV_FW, peakEl = Math.floor(best / GV_FW);
  // top of the glow near the brightest azimuth
  let top = peakEl;
  for (let d = -8; d <= 8; d++) {
    const ai = (peakAz + d + 360) % 360;
    let cm = 0; for (let ei = 2; ei < GV_FH; ei++) cm = Math.max(cm, tot(ei * GV_FW + ai));
    for (let ei = GV_FH - 1; ei >= 2; ei--) { const k = ei * GV_FW + ai; if (gvMaxP[k] >= GV_MIN_P && tot(k) >= Math.max(GV_T, 0.25 * cm)) { top = Math.max(top, ei); break; } }
  }
  // azimuth spread around the peak
  let left = 0, right = 0;
  while (left < 180 && colMax[(peakAz - left - 1 + 360) % 360] >= GV_T) left++;
  while (right < 180 && colMax[(peakAz + right + 1) % 360] >= GV_T) right++;
  const zen = tot(90 * GV_FW) >= GV_T && gvMaxP[90 * GV_FW] >= GV_MIN_P;
  let pMax = 0; for (let k = 0; k < gvMaxP.length; k++) if (gvMaxP[k] > pMax) pMax = gvMaxP[k];
  return { visible: true, peakAz, peakEl, top, from: peakAz - left, to: peakAz + right, all: left + right >= 300, zenith: zen, pMax };
}

function gvPoleBearing(lat, lon) {
  // face the pole the oval sits around: north in the northern hemisphere, south in the southern
  return geomagLat(lat, lon) < 0 ? 180 : 0;
}
function gvSun(lat, lon, date) {
  const s = subsolar(date), p = lat * DEG, l = lon * DEG, q = s.lat * DEG, m = s.lon * DEG;
  const S = [Math.cos(q) * Math.cos(m), Math.cos(q) * Math.sin(m), Math.sin(q)];
  const e = -Math.sin(l) * S[0] + Math.cos(l) * S[1];
  const n = -Math.sin(p) * Math.cos(l) * S[0] - Math.sin(p) * Math.sin(l) * S[1] + Math.cos(p) * S[2];
  return { el: sunElevation(lat, lon, date), az: (Math.atan2(e, n) / DEG + 360) % 360 };
}
function gvMoon(lat, lon, date) {
  try {
    const M = SHARED.moon;
    if (!M || typeof M.altAz !== 'function') return null;
    const aa = M.altAz(lat, lon, date);
    if (!aa || !Number.isFinite(aa.alt) || !Number.isFinite(aa.az)) return null;
    let illum = 0.5;
    if (typeof M.phase === 'function') { const ph = M.phase(date); if (ph && Number.isFinite(ph.illum)) illum = Math.max(0, Math.min(1, ph.illum)); }
    return { alt: aa.alt, az: ((aa.az % 360) + 360) % 360, illum };
  } catch (e) { return null; }
}
function gvCloud(lat, lon, date) {
  const token = ++GV.cloudToken;
  GV.cloud = null;
  try {
    const C = SHARED.clouds;
    if (!C || typeof C.coverAt !== 'function') return;
    Promise.resolve(C.coverAt(lat, lon, date)).then(v => {
      if (token !== GV.cloudToken) return;
      if (v && typeof v === 'object') v = [v.cover, v.pct, v.percent, v.total, v.value].find(Number.isFinite);
      if (!Number.isFinite(v)) return;
      GV.cloud = Math.round(v <= 1 ? v * 100 : v);
      gvText();
    }).catch(() => {});
  } catch (e) {}
}

// ---- Words ----
function gvText() {
  if (!selected) return;
  const a = GV.info || { visible: false }, s = GV.sunEl, parts = [];
  const where = a.visible ? (a.all ? 'all around the sky' : (a.to - a.from >= 70 ? 'from the ' + gvWord(a.from) + ' round to the ' + gvWord(a.to) : '')) : '';
  if (s > -0.8) {
    parts.push('The sun is up here, so the aurora cannot be seen.');
    if (a.visible) parts.push('The forecast does put some to the ' + gvWord(a.peakAz) + ' right now, hidden by daylight.');
  } else if (!a.visible) {
    parts.push('Nothing above your horizon right now.');
    if (s > -12) parts.push('The sky is still in twilight here.');
  } else {
    if (s > -6) parts.push('The sky is still bright with twilight, so only a strong display would show.');
    if (a.zenith || a.top >= 60) {
      parts.push('Aurora is forecast overhead. Look straight up, and toward the ' + gvWord(a.peakAz) + ' where it is brightest.');
    } else if (a.peakEl < 18) {
      parts.push('Look ' + gvWord(a.peakAz) + ', low on the horizon. The top of the glow would sit about ' + a.top + ' degrees up' + (where ? ', spread ' + where : '') + '.');
    } else {
      parts.push('Look ' + gvWord(a.peakAz) + ', about ' + a.peakEl + ' degrees up. The glow would reach about ' + a.top + ' degrees' + (where ? ', spread ' + where : '') + '.');
    }
    if (a.pMax < 0.1) parts.push('It would be faint, more likely to show on a camera than to the eye.');
    if (s > -12 && s <= -6) parts.push('Twilight will wash out the fainter light.');
    if (GV.moon && GV.moon.alt > 0 && GV.moon.illum > 0.6) parts.push('A bright moon is up, which will wash out some of it.');
  }
  if (GV.cloud != null) parts.push(GV.cloud >= 70 ? 'Cloud cover is about ' + GV.cloud + '%, which would likely hide it.' : 'Cloud cover is about ' + GV.cloud + '%.');
  gvSummary.textContent = parts.join(' ');
  if (GV.open) gvLayout();
  gvFine.textContent = 'An illustration worked out from ' + (snapshotAt ? 'a saved snapshot of ' : '') + 'NOAA\'s forecast, not a photograph. Light shown 100 to 300 km up' + (isLive() ? '' : ', for the time you picked') + '. Drag to look around.';
}
function gvMeta2() {
  if (!selected) return;
  const t = viewTime(), f = zoned(selected.tz);
  const s = Math.round(GV.sunEl);
  const sun = s > 0 ? 'sun ' + s + '° up' : s === 0 ? 'sun on the horizon' : 'sun ' + (-s) + '° below the horizon';
  gvMeta.textContent = 'Facing ' + gvWord(GV.az) + ' at ' + (isLive() ? '' : f.day.format(t) + ', ') + f.time.format(t) + (selected.tz ? ' local time' : ' your time') + '. ' + sun.charAt(0).toUpperCase() + sun.slice(1) + '.';
}

// ---- Layout and drawing ----
function gvLayout() {
  const W = window.innerWidth, H = window.innerHeight;
  const sized = W !== GV.W || H !== GV.H;
  GV.W = W; GV.H = H;
  // leave room under the horizon for the compass strip and the summary
  GV.groundPx = Math.round(Math.max(H * 0.2, gvFoot.offsetHeight + 70));
  GV.degPx = Math.min(130 / W, 84 / Math.max(200, H - GV.groundPx));
  if (sized || !GV.sized) {
    GV.sized = true;
    if (GV.renderer) { GV.renderer.setSize(W, H, false); GV.mat.uniforms.res.value.set(W, H); }
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    gvGuides.width = Math.round(W * dpr); gvGuides.height = Math.round(H * dpr);
    GV.dpr = dpr;
  }
  gvClampEl();
  GV.guidesDirty = true;
}
const gvCenterEl = () => (GV.H / 2 - GV.groundPx) * GV.degPx + GV.elOff;
function gvClampEl() {
  const topEl0 = (GV.H - GV.groundPx) * GV.degPx;
  GV.elOff = Math.max(0, Math.min(Math.max(0, 92 - topEl0), GV.elOff));
  // once the horizon drops behind the summary, give the text a dark backing
  gvRoot.classList.toggle('lifted', GV.elOff * 1 / GV.degPx > 40);
}
function gvDrawGuides() {
  const g = gvGuides.getContext('2d'), W = GV.W, H = GV.H, dp = GV.degPx, cEl = gvCenterEl();
  g.setTransform(GV.dpr, 0, 0, GV.dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const yOf = el => H / 2 - (el - cEl) / dp;
  const xOf = az => W / 2 + gvWrap(az - GV.az) / dp;
  const day = GV.sunEl > -0.8;
  const ink = day ? 'rgba(10,14,24,' : 'rgba(244,241,234,';
  g.font = '500 10.5px ' + getComputedStyle(document.body).getPropertyValue('--font-body');
  g.textBaseline = 'alphabetic';
  const headBottom = gvHead.getBoundingClientRect().bottom + 8;
  // elevation guides
  for (const el of [10, 30, 60]) {
    const y = Math.round(yOf(el)) + 0.5;
    if (y < 0 || y > H) continue;
    g.strokeStyle = ink + '0.13)'; g.lineWidth = 1; g.setLineDash([2, 5]);
    g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke();
    g.setLineDash([]);
    if (y - 6 > headBottom) { g.fillStyle = ink + '0.5)'; g.fillText(el + '°', 20, y - 6); }
  }
  // compass strip just under the horizon
  const y0 = yOf(0);
  if (y0 < H - 10) {
    const span = W * dp / 2 + 5;
    for (let a = Math.ceil((GV.az - span) / 5) * 5; a <= GV.az + span; a += 5) {
      const x = Math.round(xOf(a)) + 0.5, n = ((a % 360) + 360) % 360;
      const major = n % 45 === 0, mid = n % 15 === 0;
      g.strokeStyle = 'rgba(244,241,234,' + (major ? 0.55 : mid ? 0.28 : 0.14) + ')';
      g.beginPath(); g.moveTo(x, y0 + 10); g.lineTo(x, y0 + 10 + (major ? 7 : mid ? 5 : 3)); g.stroke();
      if (major) {
        const label = GV_LABELS[n / 45];
        g.fillStyle = n === 0 ? 'rgba(244,241,234,0.95)' : 'rgba(244,241,234,0.62)';
        if ('letterSpacing' in g) g.letterSpacing = '0.18em';
        const w = g.measureText(label).width;
        g.fillText(label, x - w / 2 + 1, y0 + 34);
        if ('letterSpacing' in g) g.letterSpacing = '0px';
      } else if (mid) {
        g.fillStyle = 'rgba(244,241,234,0.32)';
        const t = String(n), w = g.measureText(t).width;
        g.fillText(t, x - w / 2, y0 + 34);
      }
    }
  }
  // where to look: brightest bearing and the top of the glow
  const a = GV.info;
  if (a && a.visible && !day) {
    const x = Math.round(xOf(a.peakAz)) + 0.5;
    if (x > 0 && x < W) {
      const yt = yOf(a.top);
      g.strokeStyle = 'rgba(111,242,180,0.55)'; g.lineWidth = 1;
      g.beginPath(); g.moveTo(x - 9, Math.round(yt) + 0.5); g.lineTo(x + 9, Math.round(yt) + 0.5); g.stroke();
      g.fillStyle = 'rgba(111,242,180,0.9)';
      const label = 'Top of glow ' + a.top + '°';
      const tx = Math.min(W - g.measureText(label).width - 16, x + 14);
      if (yt - 4 > headBottom) g.fillText(label, tx, yt + 4);
      g.beginPath(); g.arc(x, y0 + 4, 2.5, 0, Math.PI * 2); g.fill();
    }
  }
  GV.guidesDirty = false;
}

function gvRecompute() {
  if (!selected || !haveGrid) return;
  const t = viewTime();
  const sun = gvSun(selected.lat, selected.lon, t);
  GV.sunEl = sun.el; GV.sunAz = sun.az;
  GV.moon = gvMoon(selected.lat, selected.lon, t);
  gvComputeField(selected.lat, selected.lon);
  GV.info = gvAnalyse();
  if (GV.mat) {
    const U = GV.mat.uniforms;
    U.sunEl.value = sun.el; U.sunAz.value = sun.az;
    U.auroraVis.value = 1 - THREE.MathUtils.smoothstep(sun.el, -15, -3);
    U.starVis.value = (1 - THREE.MathUtils.smoothstep(sun.el, -16, -5)) * (GV.moon && GV.moon.alt > 0 ? 1 - 0.45 * GV.moon.illum : 1);
    U.moon.value.set(GV.moon ? GV.moon.az : 0, GV.moon ? GV.moon.alt : -90, GV.moon ? GV.moon.illum : 0, GV.moon ? 1 : 0);
    U.seed.value = (Math.abs(selected.lat * 7.3 + selected.lon * 3.1) % 50);
  }
  GV.dirty = false; GV.lastCalc = performance.now(); GV.guidesDirty = true;
  gvText(); gvMeta2();
}

function gvOpen() {
  if (!selected || (!GV.renderer && !gvBuild())) return;
  GV.returnFocus = document.activeElement;
  GV.open = true;
  gvRoot.hidden = false;
  document.body.classList.add('gv-on');
  for (const el of [...document.querySelectorAll('.sheet, .top, .timebar, .tools'), canvas]) if (el) el.inert = true;
  gvTitle.textContent = selected.name;
  GV.az = gvPoleBearing(selected.lat, selected.lon); GV.elOff = 0;
  gvCloud(selected.lat, selected.lon, viewTime());
  gvRecompute();
  gvLayout();
  gvClose.focus({ preventScroll: true });
}
function gvHide() {
  if (!GV.open) return;
  GV.open = false;
  gvRoot.hidden = true;
  document.body.classList.remove('gv-on');
  for (const el of [...document.querySelectorAll('.sheet, .top, .timebar, .tools'), canvas]) if (el) el.inert = false;
  if (GV.returnFocus && GV.returnFocus.focus) GV.returnFocus.focus({ preventScroll: true }); else gvBtn.focus();
}
gvBtn.addEventListener('click', gvOpen);
gvClose.addEventListener('click', gvHide);
document.addEventListener('keydown', e => {
  if (!GV.open) return;
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); gvHide(); }
  else if (e.key === 'Tab') { e.preventDefault(); gvClose.focus(); }
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); GV.az = (GV.az + (e.key === 'ArrowLeft' ? -10 : 10) + 360) % 360; GV.guidesDirty = true; gvMeta2(); }
  else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); GV.elOff += e.key === 'ArrowUp' ? 5 : -5; gvClampEl(); GV.guidesDirty = true; }
}, true);
window.addEventListener('resize', () => { if (GV.open) gvLayout(); });

// drag to look around
let gvDrag = null;
gvRoot.addEventListener('pointerdown', e => {
  if (e.target.closest('button')) return;
  gvDrag = { x: e.clientX, y: e.clientY, az: GV.az, el: GV.elOff };
  gvRoot.setPointerCapture(e.pointerId);
  gvRoot.classList.add('dragging');
});
gvRoot.addEventListener('pointermove', e => {
  if (!gvDrag) return;
  GV.az = ((gvDrag.az - (e.clientX - gvDrag.x) * GV.degPx) % 360 + 360) % 360;
  GV.elOff = gvDrag.el + (e.clientY - gvDrag.y) * GV.degPx;
  gvClampEl();
  GV.guidesDirty = true;
  gvMeta2();
});
const gvEnd = () => { gvDrag = null; gvRoot.classList.remove('dragging'); };
gvRoot.addEventListener('pointerup', gvEnd);
gvRoot.addEventListener('pointercancel', gvEnd);
gvRoot.addEventListener('wheel', e => e.preventDefault(), { passive: false });

HOOKS.ready.push(() => { if (GV.ok) gvBtn.hidden = false; });
HOOKS.data.push(() => { GV.dirty = true; });
HOOKS.time.push(() => { GV.dirty = true; if (GV.open && selected && !isLive()) gvCloud(selected.lat, selected.lon, viewTime()); });
HOOKS.place.push(p => {
  if (!GV.open || !p) return;
  gvTitle.textContent = p.name;
  GV.az = gvPoleBearing(p.lat, p.lon); GV.elOff = 0;
  gvCloud(p.lat, p.lon, viewTime());
  GV.dirty = true; GV.lastCalc = 0;
});
HOOKS.frame.push(seconds => {
  if (!GV.open || !GV.renderer) return;
  if (GV.dirty && performance.now() - GV.lastCalc > 250) gvRecompute();
  const U = GV.mat.uniforms;
  U.time.value = reducedMotion ? 0 : seconds;
  U.degPx.value = GV.degPx; U.cAz.value = GV.az; U.cEl.value = gvCenterEl();
  GV.renderer.render(GV.scene, GV.cam);
  if (GV.guidesDirty) gvDrawGuides();
});

SHARED.ground = { open: gvOpen, close: gvHide, isOpen: () => GV.open };
