import * as THREE from 'three';
import { $, HOOKS, SHARED, SMALL, isLive, reducedMotion, renderPlaces, renderer, scene, selected, sunDir, viewTime } from '../core.js';

// Cloud cover from the Open-Meteo weather forecast: a coarse global grid drawn as a soft cloud layer,
// plus the hourly forecast for the selected place, used to say whether the sky will be clear enough.
const CLOUD_API = 'https://api.open-meteo.com/v1/forecast';
const CLOUD_QUERY = '&hourly=cloud_cover&past_days=1&forecast_days=4&timeformat=unixtime&timezone=GMT';
const HOUR = 3600000;
// One request for the whole globe: 17 rows (80°S to 80°N) by 24 columns (every 15°) = 408 points.
// Open-Meteo counts each point as a call, so this stays well inside its per-minute and per-day allowance.
const CG = { lat0: -80, dLat: 10, nLat: 17, lon0: -180, dLon: 15, nLon: 24 };
const STORE_KEY = 'aurora-clouds-grid', TOGGLE_KEY = 'aurora-clouds';

let field = null;        // { ...grid geometry, t0, n, cover: Uint8Array (255 = missing), fetched: Date, src }
let point = null;        // { lat, lon, t0, n, cover, fetched } hourly forecast for the selected place
let lastTry = 0, pointKey = '', pointAbort = null;

// ---------- Data ----------
async function cloudFetch(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error('Open-Meteo answered ' + res.status);
  return res.json();
}
// Turns Open-Meteo's per-location hourly series into one flat array: hour, then row, then column.
function seriesToField(list, geo) {
  const cells = geo.nLat * geo.nLon;
  if (!Array.isArray(list) || list.length !== cells) throw new Error('Unexpected cloud grid size');
  const t0 = list[0].hourly.time[0] * 1000, n = list[0].hourly.time.length;
  const cover = new Uint8Array(n * cells).fill(255);
  list.forEach((s, k) => {
    const t = s.hourly.time, v = s.hourly.cloud_cover;
    for (let i = 0; i < t.length; i++) {
      const h = Math.round((t[i] * 1000 - t0) / HOUR);
      if (h >= 0 && h < n && v[i] != null) cover[h * cells + k] = Math.max(0, Math.min(100, Math.round(v[i])));
    }
  });
  return { ...geo, t0, n, cover };
}
const toB64 = bytes => { let s = ''; for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192)); return btoa(s); };
const fromB64 = str => { const s = atob(str), b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return b; };
// Same layout as the optional saved copy at data/clouds.json.
const packField = f => ({ fetched: f.fetched.toISOString(), grid: { lat0: f.lat0, dLat: f.dLat, nLat: f.nLat, lon0: f.lon0, dLon: f.dLon, nLon: f.nLon }, t0: new Date(f.t0).toISOString(), hours: f.n, cover: toB64(f.cover) });
function unpackField(o, src) {
  const g = o.grid, cover = fromB64(o.cover), fetched = new Date(o.fetched), t0 = Date.parse(o.t0);
  if (!g || cover.length !== o.hours * g.nLat * g.nLon || isNaN(fetched) || isNaN(t0)) throw new Error('Bad cloud file');
  return { lat0: g.lat0, dLat: g.dLat, nLat: g.nLat, lon0: g.lon0, dLon: g.dLon, nLon: g.nLon, t0, n: o.hours, cover, fetched, src };
}
function readStore() { try { const o = JSON.parse(localStorage.getItem(STORE_KEY) || 'null'); return o ? unpackField(o, 'live') : null; } catch (e) { return null; } }

async function loadGrid() {
  lastTry = Date.now();
  const cached = readStore();
  if (cached && Date.now() - cached.fetched < HOUR) return useField(cached);
  try {
    const lats = [], lons = [];
    for (let j = 0; j < CG.nLat; j++) for (let i = 0; i < CG.nLon; i++) { lats.push(CG.lat0 + j * CG.dLat); lons.push(CG.lon0 + i * CG.dLon); }
    const json = await cloudFetch(CLOUD_API + '?latitude=' + lats.join(',') + '&longitude=' + lons.join(',') + CLOUD_QUERY);
    const f = seriesToField(json, CG);
    f.fetched = new Date(); f.src = 'live';
    try { localStorage.setItem(STORE_KEY, JSON.stringify(packField(f))); } catch (e) {}
    return useField(f);
  } catch (e) {
    // Blocked or rate limited: use whichever saved copy is newer, the one from an earlier visit or the file beside the page.
    let snap = null;
    try { const res = await fetch('data/clouds.json', { cache: 'no-store' }); if (res.ok) snap = unpackField(await res.json(), 'snapshot'); } catch (e2) {}
    const best = [cached, snap].filter(Boolean).sort((a, b) => b.fetched - a.fetched)[0];
    if (best) useField(best);
    else if (!field) console.warn('Cloud forecast unavailable', e.message);
  }
}
function useField(f) {
  field = f;
  drawCover();
  if (field) { cloudBtn.hidden = false; fadeTo(cloudsOn ? 1 : 0); }
  renderCloudText();
  renderPlaces();
}

async function loadPoint(place) {
  if (!place) return;
  const key = place.lat.toFixed(2) + ',' + place.lon.toFixed(2);
  if (key === pointKey && point && Date.now() - point.fetched < HOUR) return;
  pointKey = key;
  if (pointAbort) pointAbort.abort();
  const ctl = pointAbort = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15000);
  try {
    const res = await fetch(CLOUD_API + '?latitude=' + place.lat.toFixed(2) + '&longitude=' + place.lon.toFixed(2) + CLOUD_QUERY, { signal: ctl.signal });
    if (!res.ok) throw new Error('Open-Meteo answered ' + res.status);
    const s = await res.json();
    if (pointKey !== key) return;
    const t = s.hourly.time, v = s.hourly.cloud_cover, t0 = t[0] * 1000;
    const cover = new Uint8Array(t.length).fill(255);
    for (let i = 0; i < t.length; i++) if (v[i] != null) cover[Math.round((t[i] * 1000 - t0) / HOUR)] = Math.max(0, Math.min(100, Math.round(v[i])));
    point = { lat: +place.lat.toFixed(2), lon: +place.lon.toFixed(2), t0, n: t.length, cover, fetched: new Date() };
    renderCloudText();
    renderPlaces();
  } catch (e) {
    // The grid still gives an estimate for this place.
    if (pointKey === key) point = null;
  } finally { clearTimeout(timer); }
}

// ---------- Sampling ----------
// Fractional hour index, or null outside the data (half an hour of slack at each end).
function hourIndex(s, t) { const h = (t - s.t0) / HOUR; return h < -0.5 || h > s.n - 0.5 ? null : Math.max(0, Math.min(s.n - 1, h)); }
function pointCover(t) {
  const h = hourIndex(point, t); if (h == null) return null;
  const a = point.cover[Math.floor(h)], b = point.cover[Math.min(point.n - 1, Math.floor(h) + 1)], w = h - Math.floor(h);
  if (a === 255) return b === 255 ? null : b;
  return b === 255 ? a : a + (b - a) * w;
}
// Bilinear in space and linear in time, skipping missing values.
function gridCover(lat, lon, t) {
  const f = field, h = hourIndex(f, t); if (h == null) return null;
  const cells = f.nLat * f.nLon;
  const y = Math.max(0, Math.min(f.nLat - 1, (lat - f.lat0) / f.dLat)), j0 = Math.min(f.nLat - 2, Math.floor(y)), wy = y - j0;
  const x = ((((lon - f.lon0) / f.dLon) % f.nLon) + f.nLon) % f.nLon, i0 = Math.floor(x), i1 = (i0 + 1) % f.nLon, wx = x - i0;
  const h0 = Math.floor(h), h1 = Math.min(f.n - 1, h0 + 1), wh = h - h0;
  let sum = 0, wsum = 0;
  for (const [hh, a] of [[h0, 1 - wh], [h1, wh]]) for (const [jj, b] of [[j0, 1 - wy], [j0 + 1, wy]]) for (const [ii, c] of [[i0, 1 - wx], [i1, wx]]) {
    const w = a * b * c; if (w <= 0) continue;
    const v = f.cover[hh * cells + jj * f.nLon + ii];
    if (v !== 255) { sum += v * w; wsum += w; }
  }
  return wsum > 0.25 ? sum / wsum : null;
}
function coverAt(lat, lon, date) {
  const t = +date;
  if (point && Math.abs(lat - point.lat) < 0.05 && Math.abs(lon - point.lon) < 0.05) { const v = pointCover(t); if (v != null) return v; }
  return field ? gridCover(lat, lon, t) : null;
}
SHARED.clouds = { coverAt, source: () => field ? { kind: field.src, fetched: field.fetched } : null };

const CLOUD_WORDS = [[12, 'Clear'], [35, 'Mostly clear'], [65, 'Partly cloudy'], [88, 'Mostly cloudy'], [101, 'Overcast']];
const describe = c => CLOUD_WORDS.find(([max]) => c < max)[1];

// Average cover at the place over a viewing window, sampled hourly.
HOOKS.windowNote.push((w, place) => {
  if (w.src === 'outlook' || !place || !field) return null;
  let sum = 0, got = 0, want = 0;
  for (let t = w.start; t <= Math.max(w.start, w.end - HOUR / 2); t += HOUR) { want++; const c = coverAt(place.lat, place.lon, t); if (c != null) { sum += c; got++; } }
  if (!got || got < want / 2) return null;
  const c = sum / got;
  return c >= 88 ? { text: 'overcast', weight: 3 } : c >= 65 ? { text: 'mostly cloudy', weight: 3 } : c >= 35 ? { text: 'partly cloudy', weight: 1 } : { text: c < 12 ? 'clear skies' : 'mostly clear', weight: 0.8 };
});

// ---------- Text in the place spotlight ----------
const skyRow = document.createElement('div');
skyRow.className = 'fact fact-cloud'; skyRow.hidden = true;
const skyLabel = document.createElement('dt');
skyLabel.innerHTML = '<svg class="ic" viewBox="0 0 20 20" aria-hidden="true"><path d="M6 15.5h8.2a3.3 3.3 0 0 0 .5-6.56 4.6 4.6 0 0 0-8.9-.9A3.75 3.75 0 0 0 6 15.5z"/></svg>';
skyLabel.append('Cloud');
const skyCell = document.createElement('dd');
const skyValue = document.createElement('b');
skyCell.append(skyValue);
const skySrc = document.createElement('dd'); skySrc.className = 'fact-note';
skyRow.append(skyLabel, skyCell, skySrc);
$('slot-spot').append(skyRow);

// The note under "About the data" says so when the cloud forecast is a saved copy.
const cloudNote = $('cloudNote');

function renderCloudText() {
  const t = viewTime();
  const c = selected ? coverAt(selected.lat, selected.lon, t) : null;
  if (c == null) skyRow.hidden = true;
  else {
    skyRow.hidden = false;
    skyValue.textContent = describe(c) + ', ' + Math.round(c) + '%';
    skyRow.classList.toggle('warn', c >= 65);
    skySrc.textContent = (c >= 88 ? 'Likely to hide the aurora' : c >= 65 ? 'You will need gaps in the cloud' : '') + (isLive() ? '' : (c >= 65 ? ', at the time shown' : 'At the time shown'));
  }
  if (cloudNote) cloudNote.textContent = field && field.src === 'snapshot'
    ? ', shown here from a copy saved on ' + field.fetched.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' because this page cannot reach it'
    : '';
}

// ---------- The cloud layer ----------
const coverPixels = new Uint8Array(CG.nLon * CG.nLat * 4);
const coverTex = new THREE.DataTexture(coverPixels, CG.nLon, CG.nLat, THREE.RGBAFormat);
coverTex.magFilter = coverTex.minFilter = THREE.LinearFilter;
coverTex.wrapS = THREE.RepeatWrapping;
coverTex.needsUpdate = true;
// The cloud shapes change only with the hour shown, so they are painted into a map of the globe when that changes,
// and each frame only has to light that map. (Working the shapes out for every pixel of every frame cost more
// than everything else on the page put together.)
const paintUniforms = {
  cover: { value: coverTex }, drift: { value: 0 },
  geo: { value: new THREE.Vector4(CG.lat0, CG.dLat, CG.lon0, CG.dLon) }, size: { value: new THREE.Vector2(CG.nLon, CG.nLat) },
};
const paintTarget = new THREE.WebGLRenderTarget(SMALL ? 1024 : 2048, SMALL ? 512 : 1024, {
  depthBuffer: false, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter, wrapS: THREE.RepeatWrapping,
});
paintTarget.texture.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy());
const paintScene = new THREE.Scene(), paintCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
paintScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
  uniforms: paintUniforms, depthTest: false, depthWrite: false,
  vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
  fragmentShader: `uniform sampler2D cover; uniform float drift; uniform vec4 geo; uniform vec2 size; varying vec2 vUv;
    float hash(vec3 p){ p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
    float noise(vec3 x){ vec3 i = floor(x), f = fract(x); f = f * f * (3.0 - 2.0 * f);
      return mix(mix(mix(hash(i), hash(i + vec3(1,0,0)), f.x), mix(hash(i + vec3(0,1,0)), hash(i + vec3(1,1,0)), f.x), f.y),
                 mix(mix(hash(i + vec3(0,0,1)), hash(i + vec3(1,0,1)), f.x), mix(hash(i + vec3(0,1,1)), hash(i + vec3(1,1,1)), f.x), f.y), f.z); }
    void main(){
      // where this point of the map sits on the globe
      float around = vUv.x * 6.2831853, up = vUv.y * 3.1415927;
      vec3 n = vec3(-cos(around) * sin(up), -cos(up), sin(around) * sin(up));
      // Cloud shapes: stretched along the latitude lines, slowly changing with the displayed hour.
      vec3 q = vec3(n.x, n.y * 1.7, n.z) * 5.0 + vec3(drift, 0.0, -drift * 0.6);
      vec3 w = vec3(noise(q * 0.7 + 11.0), noise(q * 0.7 + 23.0), noise(q * 0.7 + 37.0)) - 0.5;
      q += w * 1.6;
      float f = 0.47 * noise(q) + 0.26 * noise(q * 2.03 + 5.1) + 0.14 * noise(q * 4.1 + 9.7) + 0.08 * noise(q * 8.3 + 2.3) + 0.05 * noise(q * 17.0 + 7.7);
      float fine = noise(q * 11.0 + 3.3);
      // Forecast cover, looked up at a slightly wobbled position so the coarse grid does not show.
      float lon = (vUv.x - 0.5) * 360.0 + w.x * geo.w * 1.1, lat = vUv.y * 180.0 - 90.0 + w.y * geo.y * 1.1;
      vec2 uv = vec2(((lon - geo.z) / geo.w + 0.5) / size.x, ((lat - geo.x) / geo.y + 0.5) / size.y);
      float c = texture2D(cover, uv).r * 2.55;
      // More cover means a lower threshold on the noise, so the covered share of the area roughly follows the forecast.
      float th = mix(0.72, 0.3, c);
      float dens = smoothstep(th - 0.03, th + 0.11, f) * smoothstep(0.03, 0.14, c);
      // Overcast is never a flat sheet: keep some texture inside it.
      dens = max(dens, smoothstep(0.86, 1.0, c) * (0.55 + 0.35 * smoothstep(0.35, 0.7, f)));
      dens *= 0.78 + 0.22 * fine;
      // red: how thick the cloud is. green: how bright its top is.
      gl_FragColor = vec4(dens, smoothstep(th, th + 0.3, f), 0.0, 1.0);
    }`,
})));
let painted = false;
function paint() {
  const before = renderer.getRenderTarget();
  renderer.setRenderTarget(paintTarget);
  renderer.render(paintScene, paintCamera);
  renderer.setRenderTarget(before);
  painted = true;
}

const cloudUniforms = { painted: { value: paintTarget.texture }, sunDir: { value: sunDir }, opacity: { value: 0 } };
const cloudMesh = new THREE.Mesh(new THREE.SphereGeometry(1, 128, 64), new THREE.ShaderMaterial({
  uniforms: cloudUniforms,
  transparent: true, depthWrite: false,
  vertexShader: `varying vec2 vUv; varying vec3 vN;
    void main(){ vUv = uv; vN = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
  fragmentShader: `uniform sampler2D painted; uniform vec3 sunDir; uniform float opacity; varying vec2 vUv; varying vec3 vN;
    void main(){
      vec4 cloud = texture2D(painted, vUv);
      if (cloud.r < 0.01) discard;
      vec3 n = normalize(vN);
      vec3 v = normalize(cameraPosition - n);
      float d = dot(n, sunDir);
      float day = smoothstep(-0.1, 0.2, d);
      // Held well below the bloom threshold, like the sunlit ice under it.
      float lit = 0.1 + 0.32 * pow(max(d, 0.0), 0.6);
      vec3 col = mix(vec3(0.018, 0.023, 0.038), vec3(0.93, 0.95, 1.0) * lit * (0.7 + 0.5 * cloud.g), day);
      col += vec3(0.16, 0.07, 0.02) * exp(-pow((d - 0.02) / 0.06, 2.0)) * 0.5;
      float a = cloud.r * opacity * mix(0.38, 0.78, day) * smoothstep(0.0, 0.25, dot(n, v));
      gl_FragColor = vec4(col, a);
      #include <colorspace_fragment>
    }`,
}));
cloudMesh.scale.setScalar(1.003);
cloudMesh.renderOrder = -1;      // before the additive aurora shells and halo
cloudMesh.visible = false;
scene.add(cloudMesh);

// Fill the texture for the displayed time (linear between hours).
function drawCover() {
  if (!field) return;
  const t = +viewTime(), f = field, cells = f.nLat * f.nLon;
  let h = (t - f.t0) / HOUR;
  const outside = h < -0.5 || h > f.n - 0.5;
  h = Math.max(0, Math.min(f.n - 1, h));
  const h0 = Math.floor(h), h1 = Math.min(f.n - 1, h0 + 1), wh = h - h0;
  for (let k = 0; k < cells; k++) {
    let a = f.cover[h0 * cells + k], b = f.cover[h1 * cells + k];
    if (a === 255) a = b; if (b === 255) b = a;
    const v = outside || a === 255 ? 0 : a + (b - a) * wh;
    coverPixels[k * 4] = Math.round(v); coverPixels[k * 4 + 3] = 255;
  }
  coverTex.needsUpdate = true;
  paintUniforms.drift.value = ((t / HOUR) % 2000) * 0.012;
  cloudOutside = outside;
  painted = false;
  applyVisible();
}
let cloudOutside = false;

// ---------- Toggle ----------
let cloudsOn = true;
try { cloudsOn = localStorage.getItem(TOGGLE_KEY) !== 'off'; } catch (e) {}
const cloudBtn = document.createElement('button');
cloudBtn.className = 'tool'; cloudBtn.type = 'button'; cloudBtn.hidden = true;
cloudBtn.setAttribute('aria-label', 'Show clouds'); cloudBtn.dataset.tip = 'Clouds';
cloudBtn.innerHTML = '<svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><path d="M6 15.5h8.2a3.3 3.3 0 0 0 .5-6.56 4.6 4.6 0 0 0-8.9-.9A3.75 3.75 0 0 0 6 15.5z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>';
cloudBtn.setAttribute('aria-pressed', String(cloudsOn));
cloudBtn.addEventListener('click', () => {
  cloudsOn = !cloudsOn;
  cloudBtn.setAttribute('aria-pressed', String(cloudsOn));
  try { localStorage.setItem(TOGGLE_KEY, cloudsOn ? 'on' : 'off'); } catch (e) {}
  fadeTo(cloudsOn ? 1 : 0);
});
const spinBtn = $('btnSpin');
if (spinBtn && spinBtn.nextSibling) $('controls').insertBefore(cloudBtn, spinBtn.nextSibling); else $('controls').append(cloudBtn);

let fadeGoal = 0;
function fadeTo(goal) { fadeGoal = goal; if (reducedMotion) cloudUniforms.opacity.value = goal; applyVisible(); }
function applyVisible() {
  cloudMesh.visible = !!field && !cloudOutside && (cloudUniforms.opacity.value > 0.001 || fadeGoal > 0);
  if (cloudMesh.visible && !painted) paint();
}
HOOKS.frame.push((s, dt) => {
  const o = cloudUniforms.opacity.value;
  if (o === fadeGoal) return;
  const step = Math.min(0.1, Math.max(0, dt)) / 0.9;
  cloudUniforms.opacity.value = o < fadeGoal ? Math.min(fadeGoal, o + step) : Math.max(fadeGoal, o - step);
  applyVisible();
});

// ---------- Hooks ----------
HOOKS.time.push(() => { drawCover(); renderCloudText(); });
HOOKS.place.push(p => { renderCloudText(); loadPoint(p); });
HOOKS.minute.push(() => { if (Date.now() - lastTry >= HOUR) loadGrid(); });
HOOKS.ready.push(() => renderCloudText());
loadGrid();
