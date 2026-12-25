import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { createPacer } from './pace.js';
import landRaw from './data/land.json';
import popularRaw from './data/popular.json';

// ---------- Data sources (NOAA Space Weather Prediction Center) ----------
const NOAA = 'https://services.swpc.noaa.gov';
const URLS = {
  ovation: NOAA + '/json/ovation_aurora_latest.json',
  kp: NOAA + '/products/noaa-planetary-k-index.json',
  kpNow: NOAA + '/json/planetary_k_index_1m.json',
  kpForecast: NOAA + '/products/noaa-planetary-k-index-forecast.json',
  outlook: NOAA + '/text/27-day-outlook.txt',
  wind: NOAA + '/products/summary/solar-wind-speed.json',
  mag: NOAA + '/products/summary/solar-wind-mag-field.json',
};
const REFRESH_MS = 5 * 60 * 1000;
const RETRY_MS = 60 * 1000;

// City lists: [name, region, lat, lon, time zone index, popular aurora spot]. The popular spots come with the page;
// the full list of cities for the search is fetched once the globe is up, or sooner if the search is opened.
const fold = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ø/g, 'o').toLowerCase();
const toCities = raw => raw.c.map(a => ({ name: a[0], country: a[1], lat: a[2], lon: a[3], tz: raw.tz[a[4]], popular: !!a[5], key: fold(a[0] + ', ' + a[1]) }));
const CITIES = toCities(popularRaw);
const POPULAR = CITIES.slice();
let citiesAsked = false;
function loadCities() {
  if (citiesAsked) return;
  citiesAsked = true;
  import('./data/cities.json').then(m => {
    for (const c of toCities(m.default)) CITIES.push(c);
    // A pin dropped before the list arrived was named from the popular spots only: name it again.
    if (selected && selected.kind === 'pin') choose(placeFromPin(selected.lat, selected.lon));
    if (!$('picker').hidden) renderPicker();
  }).catch(() => { citiesAsked = false; });
}

const $ = id => document.getElementById(id);

// ---------- Extension points for the feature modules in src/features ----------
// frame(seconds, dt)  every rendered frame, before drawing
// ready()             once, after the first forecast has loaded
// data()              after every data refresh
// place(place)        when the selected place changes (also once at start)
// time(date)          when the displayed time changes (scrubbing, or each minute while live)
// minute()            once a minute
// windowNote(w, place) -> string | null   extra text under a viewing window row
const HOOKS = { frame: [], ready: [], data: [], place: [], time: [], minute: [], windowNote: [] };
const fired = {};
function fire(name, ...args) {
  if (name === 'ready' || name === 'place' || name === 'data') fired[name] = args;
  for (const f of HOOKS[name]) { try { f(...args); } catch (e) { console.warn('hook ' + name, e); } }
}
// Features that load after the globe is up missed the first forecast: hand them what already happened.
export async function lateFeatures(load) {
  const names = ['ready', 'place', 'data'], before = names.map(n => HOOKS[n].length);
  await load();
  names.forEach((n, i) => { if (fired[n]) for (const f of HOOKS[n].slice(before[i])) { try { f(...fired[n]); } catch (e) { console.warn('hook ' + n, e); } } });
  if (fired.ready) renderPlaces();
}
// The moment the globe is showing. null means live.
let viewOverride = null;
const viewTime = () => viewOverride || new Date();
const isLive = () => !viewOverride;
// Things one feature offers to the others, e.g. SHARED.moon, SHARED.clouds.
const SHARED = {};
const DEG = Math.PI / 180;

// ---------- Geometry helpers ----------
// Matches three.js SphereGeometry UVs with an equirectangular map centred on 0° longitude.
function toVec(lat, lon, r = 1) {
  const p = lat * DEG, l = lon * DEG;
  return new THREE.Vector3(r * Math.cos(p) * Math.cos(l), r * Math.sin(p), -r * Math.cos(p) * Math.sin(l));
}
function toLatLon(v) {
  const n = v.clone().normalize();
  return { lat: Math.asin(n.y) / DEG, lon: Math.atan2(-n.z, n.x) / DEG };
}
// Point on Earth where the sun is overhead (accurate to a fraction of a degree).
function subsolar(date) {
  const d = date.getTime() / 86400000 - 10957.5;
  const g = (357.529 + 0.98560028 * d) * DEG;
  const q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * DEG;
  const e = (23.439 - 0.00000036 * d) * DEG;
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L)) / DEG;
  const dec = Math.asin(Math.sin(e) * Math.sin(L)) / DEG;
  const gmst = (18.697374558 + 24.06570982441908 * d) * 15;
  let lon = (ra - gmst) % 360;
  if (lon > 180) lon -= 360;
  if (lon < -180) lon += 360;
  return { lat: dec, lon };
}

// ---------- Scene ----------
const canvas = $('scene');
// The picture is drawn through the glow pass below, so the canvas itself needs no smoothing of its own.
const renderer = new THREE.WebGLRenderer({ canvas, antialias: false });
renderer.setClearColor(0x05070b);
const SMALL = Math.min(window.innerWidth, window.innerHeight) < 600;      // a phone, either way up
// How hard the map photographs are sharpened where the globe curves away. The most a graphics chip offers
// is usually 16, which costs far more than it shows under the glow at the edge of the globe.
const SHARPEN = Math.min(SMALL ? 2 : 4, renderer.capabilities.getMaxAnisotropy());
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 200);
const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.enablePan = false;
controls.minDistance = 1.55;
controls.maxDistance = 7;
controls.rotateSpeed = 0.5;
controls.autoRotateSpeed = 0.35;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
controls.autoRotate = !reducedMotion;
$('btnSpin').setAttribute('aria-pressed', String(controls.autoRotate));

const sunDir = new THREE.Vector3(1, 0, 0);
const starPx = { value: 2 };

// Earth surface: drawn from coastline data so the page needs no image files.
function decodeTopology(topo) {
  const { scale, translate } = topo.transform;
  const arcs = topo.arcs.map(arc => {
    let x = 0, y = 0;
    return arc.map(([dx, dy]) => { x += dx; y += dy; return [x * scale[0] + translate[0], y * scale[1] + translate[1]]; });
  });
  const ring = ids => {
    const pts = [];
    for (const id of ids) {
      const a = id < 0 ? arcs[~id].slice().reverse() : arcs[id];
      for (let i = pts.length ? 1 : 0; i < a.length; i++) pts.push(a[i]);
    }
    return pts;
  };
  const polys = [];
  for (const g of topo.objects.land.geometries) {
    const list = g.type === 'Polygon' ? [g.arcs] : g.arcs;
    for (const poly of list) polys.push(poly.map(ring));
  }
  return polys;
}
function drawEarth() {
  const W = 2048, H = 1024;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const g = c.getContext('2d');
  const ocean = g.createLinearGradient(0, 0, 0, H);
  ocean.addColorStop(0, '#0d1b33'); ocean.addColorStop(0.5, '#0a1730'); ocean.addColorStop(1, '#0d1b33');
  g.fillStyle = ocean; g.fillRect(0, 0, W, H);
  // graticule every 30°
  g.strokeStyle = 'rgba(140,170,230,0.09)'; g.lineWidth = 1;
  for (let lon = -180; lon <= 180; lon += 30) { const x = (lon + 180) / 360 * W; g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke(); }
  for (let lat = -60; lat <= 60; lat += 30) { const y = (90 - lat) / 180 * H; g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke(); }
  const polys = decodeTopology(landRaw);
  g.beginPath();
  for (const poly of polys) for (const r of poly) {
    // Unwrap longitudes so rings that cross the date line stay in one piece, then draw three copies.
    const pts = []; let prev = null, shift = 0, latSum = 0;
    for (const [lon, lat] of r) {
      if (prev !== null) { if (lon - prev > 180) shift -= 360; else if (lon - prev < -180) shift += 360; }
      prev = lon; latSum += lat; pts.push([lon + shift, lat]);
    }
    const aroundPole = Math.abs(shift) >= 360;   // Antarctica circles the pole
    const poleY = latSum < 0 ? H + 4 : -4;
    for (const off of [-360, 0, 360]) {
      pts.forEach(([lon, lat], i) => { const x = (lon + off + 180) / 360 * W, y = (90 - lat) / 180 * H; i ? g.lineTo(x, y) : g.moveTo(x, y); });
      if (aroundPole) {
        g.lineTo((pts[pts.length - 1][0] + off + 180) / 360 * W, poleY);
        g.lineTo((pts[0][0] + off + 180) / 360 * W, poleY);
      }
      g.closePath();
    }
  }
  g.fillStyle = '#22344d'; g.fill('evenodd');
  g.strokeStyle = '#5f83ab'; g.lineWidth = 1.25; g.lineJoin = 'round'; g.stroke();
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = SHARPEN;
  return tex;
}
// Earth. It starts as the drawn coastline map and cross-fades to satellite imagery
// (day side, city lights on the night side, sun glint on water) once the image files arrive.
const earthUniforms = {
  map: { value: drawEarth() }, dayMap: { value: null }, nightMap: { value: null }, waterMap: { value: null },
  real: { value: 0 }, sunDir: { value: sunDir },
};
const earth = new THREE.Mesh(
  new THREE.SphereGeometry(1, 160, 80),
  new THREE.ShaderMaterial({
    uniforms: earthUniforms, extensions: { derivatives: true },
    vertexShader: `varying vec2 vUv; varying vec3 vN;
      void main(){ vUv = uv; vN = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
    fragmentShader: `uniform sampler2D map, dayMap, nightMap, waterMap; uniform float real; uniform vec3 sunDir; varying vec2 vUv; varying vec3 vN;
      void main(){
        vec3 n = normalize(vN);
        vec3 v = normalize(cameraPosition - n);
        float d = dot(n, sunDir);
        float day = smoothstep(-0.14, 0.22, d);
        // the drawn map, until the photographs have faded in over it
        vec3 col = vec3(0.0);
        if (real < 1.0) col = texture2D(map, vUv).rgb * mix(0.55, 1.9, day) + vec3(0.03, 0.07, 0.13) * day;
        if (real > 0.0) {
          vec3 dayC = texture2D(dayMap, vUv).rgb;
          vec3 nightC = texture2D(nightMap, vUv).rgb;
          float water = texture2D(waterMap, vUv).r;
          // ice and cloud-white are held back so the sunlit poles do not glare
          float lum = dot(dayC, vec3(0.3, 0.59, 0.11));
          vec3 lit = dayC * mix(1.0, 0.5, smoothstep(0.45, 0.9, lum)) * (0.2 + 0.78 * pow(max(d, 0.0), 0.7));
          vec3 h = normalize(v + sunDir);
          lit += vec3(1.0, 0.93, 0.8) * pow(max(dot(n, h), 0.0), 420.0) * water * 0.14;
          vec3 dark = dayC * vec3(0.012, 0.02, 0.04) + pow(nightC, vec3(1.9)) * vec3(2.6, 2.1, 1.4);
          col = mix(col, mix(dark, lit, day), real);
        }
        if (real < 1.0) col += vec3(0.2, 0.08, 0.02) * exp(-pow((d - 0.03) / 0.055, 2.0)) * 0.6 * (1.0 - real);
        // air glow toward the limb, stronger on the sunlit side
        float facing = dot(n, v);
        float fres = pow(1.0 - max(facing, 0.0), 3.2);
        col += vec3(0.2, 0.45, 1.0) * fres * (0.12 + 0.7 * smoothstep(-0.45, 0.35, d));
        // The outermost pixel of the globe is blended into the halo just beyond it, which gives a smooth edge
        // without the cost of smoothing the whole picture.
        vec3 beyond = vec3(0.12, 0.33, 1.0) * 0.5 * (0.18 + 0.82 * smoothstep(-0.55, 0.45, d));
        col = mix(beyond, col, smoothstep(0.0, fwidth(facing) * 1.5, facing));
        gl_FragColor = vec4(col, 1.0);
        #include <colorspace_fragment>
      }`,
  })
);
scene.add(earth);
{
  const loader = new THREE.TextureLoader();
  const load = (url, srgb) => new Promise((ok, fail) => loader.load(url, t => {
    if (srgb) t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = srgb ? SHARPEN : 1;
    ok(t);
  }, undefined, fail));
  // Phones get the photographs at half the size: a quarter of the download and of the graphics memory.
  const size = SMALL ? '-2k' : '';
  Promise.all([load('img/earth-day' + size + '.webp', true), load('img/earth-night' + size + '.webp', true), load('img/earth-water.webp', false)]).then(([day, night, water]) => {
    earthUniforms.dayMap.value = day; earthUniforms.nightMap.value = night; earthUniforms.waterMap.value = water;
    const start = performance.now();
    const fade = () => { const k = Math.min(1, (performance.now() - start) / 1400); earthUniforms.real.value = reducedMotion ? 1 : k * k * (3 - 2 * k); if (k < 1) requestAnimationFrame(fade); };
    fade();
  }).catch(() => { /* no image files beside the page: keep the drawn globe */ });
  load('img/sky.webp', true).then(sky => {
    const dome = new THREE.Mesh(new THREE.SphereGeometry(90, 48, 24), new THREE.MeshBasicMaterial({ map: sky, side: THREE.BackSide, color: 0x8a93a8, depthWrite: false }));
    dome.rotation.set(0.5, 1.2, 0.3);
    scene.add(dome);
  }).catch(() => {});
}

// Aurora: the OVATION grid (360 x 181, one cell per degree) drives a stack of thin shells.
// Stacking gives the light real height, so it reads as curtains when seen from the side.
const GRID_W = 360, GRID_H = 181;
const grid = new Float32Array(GRID_W * GRID_H);
const gridPixels = new Uint8Array(GRID_W * GRID_H * 4);
const auroraTex = new THREE.DataTexture(gridPixels, GRID_W, GRID_H, THREE.RGBAFormat);
auroraTex.magFilter = auroraTex.minFilter = THREE.LinearFilter;
auroraTex.wrapS = THREE.RepeatWrapping;
auroraTex.needsUpdate = true;
const auroraUniforms = { data: { value: auroraTex }, time: { value: 0 }, fine: { value: 5.5 } };
// A phone's globe is half the size on screen, so it needs fewer shells for the same smooth look.
const AURORA_LAYERS = SMALL ? 8 : 14;
// The shells are two caps, not whole spheres, and reach only as far from the poles as the forecast does
// (see fitAuroraCaps): nothing is drawn, or worked out, where there is no light to show.
const auroraCap = (south, span) => {
  const g = new THREE.SphereGeometry(1, 96, 24, 0, Math.PI * 2, south ? Math.PI - span : 0, span);
  const uv = g.attributes.uv;      // back to whole-globe coordinates, which the forecast grid is looked up by
  for (let i = 0; i < uv.count; i++) uv.setY(i, south ? uv.getY(i) * span / Math.PI : 1 - (1 - uv.getY(i)) * span / Math.PI);
  return g;
};
let auroraCaps = [auroraCap(false, 15 * DEG), auroraCap(true, 15 * DEG)], capReach = 15;
const auroraShells = [];
// On a device that cannot keep up, the shells move out of the main scene and are drawn apart from the rest
// (see AuroraPass). A copy of the globe that writes depth only is in there, so the far side stays hidden.
const auroraScene = new THREE.Scene();
{
  const hide = new THREE.Mesh(earth.geometry, new THREE.MeshBasicMaterial({ colorWrite: false }));
  hide.renderOrder = -1;
  auroraScene.add(hide);
}
function fitAuroraCaps(reach) {
  // reach: how many degrees from a pole the light gets. Two more for the soft edge, then rounded up to a step of five.
  const span = Math.max(15, Math.min(90, Math.ceil((reach + 2) / 5) * 5));
  if (span === capReach) return;
  capReach = span;
  const old = auroraCaps;
  auroraCaps = [auroraCap(false, span * DEG), auroraCap(true, span * DEG)];
  auroraShells.forEach((shell, i) => { shell.geometry = auroraCaps[i % 2]; });
  old.forEach(g => g.dispose());
}
for (let i = 0; i < AURORA_LAYERS; i++) {
  const h = i / (AURORA_LAYERS - 1);
  const material = new THREE.ShaderMaterial({
    uniforms: { ...auroraUniforms, h: { value: h }, gain: { value: 0.36 * 14 / AURORA_LAYERS } },
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
    fragmentShader: `uniform sampler2D data; uniform float time, h, gain, fine; varying vec2 vUv;
      float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float noise(vec2 p){ vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
        return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y); }
      void main(){
        float lon = (vUv.x - 0.5) * 360.0, lat = vUv.y * 180.0 - 90.0;
        vec2 uv = vec2((lon + 0.5) / 360.0, (vUv.y * 180.0 + 0.5) / 181.0);
        float p = texture2D(data, uv).r * 2.55;           // 0..1 probability
        float base = smoothstep(0.012, 0.26, p);
        if (base <= 0.0) discard;
        // rays: fine structure that drifts along the oval. fine sets how narrow the narrowest rays are.
        float rays = 0.62 * noise(vec2(lon * 1.5 + time * 0.22, lat * 0.3 - time * 0.04)) + 0.38 * noise(vec2(lon * fine - time * 0.45, lat * 0.8));
        float reach = 0.22 + 0.78 * rays * (0.45 + 0.55 * base);      // how high this ray climbs
        float body = base * (1.0 - smoothstep(reach * 0.55, reach, h));
        float a = body * mix(1.0, 0.3, h) * (0.45 + 0.9 * rays) * gain;
        vec3 low = mix(vec3(0.1, 1.0, 0.42), vec3(0.75, 1.0, 0.25), smoothstep(0.3, 0.6, p));
        low = mix(low, vec3(1.0, 0.3, 0.7), smoothstep(0.6, 1.0, p));
        vec3 col = mix(low, vec3(0.42, 0.2, 1.0), smoothstep(0.3, 1.0, h));
        gl_FragColor = vec4(pow(col, vec3(1.7)) * a, a);
      }`,
  });
  for (const cap of auroraCaps) {
    const shell = new THREE.Mesh(cap, material);
    shell.scale.setScalar(1.008 + h * 0.07);
    auroraShells.push(shell);
    scene.add(shell);
  }
}

// Atmosphere halo beyond the limb, brighter where the sun lights the air
scene.add(new THREE.Mesh(
  new THREE.SphereGeometry(1.2, 96, 48),
  new THREE.ShaderMaterial({
    uniforms: { sunDir: { value: sunDir } },
    side: THREE.BackSide, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    vertexShader: `varying vec3 vN; varying vec3 vW; void main(){ vN = normalize(normalMatrix * normal); vW = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
    fragmentShader: `uniform vec3 sunDir; varying vec3 vN; varying vec3 vW; void main(){
      float t = clamp(abs(vN.z) / 0.553, 0.0, 1.0);   // 0 at the outer edge, 1 at the limb of the globe
      float lit = 0.18 + 0.82 * smoothstep(-0.55, 0.45, dot(normalize(vW), sunDir));
      float glow = pow(t, 3.6) * 0.5 * lit;
      gl_FragColor = vec4(vec3(0.12, 0.33, 1.0) * glow, glow); }`,
  })
));

// Stars: individual points of varied size, brightness and tint over the sky photograph
{
  const n = 5200, pos = new Float32Array(n * 3), aSize = new Float32Array(n), aTint = new Float32Array(n * 3);
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < n; i++) {
    const u = rnd() * 2 - 1, t = rnd() * Math.PI * 2, q = Math.sqrt(1 - u * u), r = 80;
    pos.set([r * q * Math.cos(t), r * u, r * q * Math.sin(t)], i * 3);
    const m = Math.pow(rnd(), 5);                       // a few bright stars, many faint ones
    aSize[i] = 0.7 + m * 2.6;
    const warm = rnd(), b = 0.25 + 0.75 * Math.pow(rnd(), 2) + m * 0.5;
    aTint.set([b * (0.85 + 0.15 * warm), b * 0.92, b * (1.0 - 0.2 * warm)], i * 3);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('aSize', new THREE.BufferAttribute(aSize, 1));
  geo.setAttribute('aTint', new THREE.BufferAttribute(aTint, 3));
  scene.add(new THREE.Points(geo, new THREE.ShaderMaterial({
    uniforms: { px: starPx },
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    vertexShader: `attribute float aSize; attribute vec3 aTint; uniform float px; varying vec3 vTint;
      void main(){ vTint = aTint; gl_PointSize = aSize * px; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: `varying vec3 vTint; void main(){ float d = length(gl_PointCoord - 0.5); float a = smoothstep(0.5, 0.05, d); gl_FragColor = vec4(vTint * a, a); }`,
  })));
}

// Pin marker: a dot, a ring, a slow pulse and a thin beam rising from the surface
const pinMarker = new THREE.Group();
pinMarker.add(new THREE.Mesh(new THREE.SphereGeometry(0.009, 16, 12), new THREE.MeshBasicMaterial({ color: 0xffffff })));
pinMarker.add(new THREE.Mesh(new THREE.RingGeometry(0.022, 0.026, 48), new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide, transparent: true, opacity: 0.9 })));
const pinPulse = new THREE.Mesh(new THREE.RingGeometry(0.024, 0.027, 48), new THREE.MeshBasicMaterial({ color: 0x6ff2b4, side: THREE.DoubleSide, transparent: true, opacity: 0, depthWrite: false }));
pinMarker.add(pinPulse);
const pinBeam = new THREE.Mesh(new THREE.CylinderGeometry(0.0006, 0.0022, 0.2, 8, 1, true), new THREE.MeshBasicMaterial({ color: 0x6ff2b4, transparent: true, opacity: 0.55, blending: THREE.AdditiveBlending, depthWrite: false }));
pinBeam.rotation.x = Math.PI / 2; pinBeam.position.z = 0.1;
pinMarker.add(pinBeam);
pinMarker.visible = false;
scene.add(pinMarker);

// ---------- Camera moves ----------
let flyTarget = null;
function flyTo(lat, lon) { flyTarget = toVec(lat, lon).normalize(); }
controls.addEventListener('start', () => { flyTarget = null; });

// The aurora is soft light and the costliest thing to draw. This pass is the first saving on a device that
// cannot keep up: it takes the shells into a buffer at half the picture's resolution (a quarter of the pixels)
// and adds that on top of the rest. While it is off the shells are part of the main scene, at full detail.
class AuroraPass extends Pass {
  constructor() {
    super();
    this.enabled = false;
    this.needsSwap = false;
    this.w = this.h = 1;
    this.target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType });
    this.quad = new FullScreenQuad(new THREE.ShaderMaterial({
      uniforms: { map: { value: this.target.texture } },
      depthTest: false, depthWrite: false, transparent: true,
      blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
      vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `uniform sampler2D map; varying vec2 vUv; void main(){ gl_FragColor = vec4(texture2D(map, vUv).rgb, 0.0); }`,
    }));
    this.black = new THREE.Color(0x000000); this.keep = new THREE.Color();
  }
  use(on) {
    this.enabled = on;
    for (const shell of auroraShells) (on ? auroraScene : scene).add(shell);
    auroraUniforms.fine.value = on ? 2.75 : 5.5;      // rays twice as wide, so half the pixels still resolve them
    this.setSize(this.w, this.h);
  }
  setSize(w, h) {
    this.w = w; this.h = h;
    const k = this.enabled ? 0.5 : 0;      // no buffer to speak of while it is off
    this.target.setSize(Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k)));
  }
  render(renderer, writeBuffer, readBuffer) {
    const auto = renderer.autoClear, alpha = renderer.getClearAlpha();
    renderer.getClearColor(this.keep);
    renderer.autoClear = false;
    renderer.setClearColor(this.black, 0);
    renderer.setRenderTarget(this.target);
    renderer.clear();
    renderer.render(auroraScene, camera);
    renderer.setClearColor(this.keep, alpha);
    renderer.setRenderTarget(readBuffer);
    this.quad.render(renderer);
    renderer.autoClear = auto;
  }
}

// Soft glow on the brightest light (aurora, city lights, sun glint)
let composer = null, auroraPass = null, outputPass = null;
try {
  composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  composer.addPass(auroraPass = new AuroraPass());
  composer.addPass(new UnrealBloomPass(new THREE.Vector2(window.innerWidth, window.innerHeight), 0.55, 0.7, 0.82));
  composer.addPass(outputPass = new OutputPass());
  outputPass.needsSwap = false;      // no pass swaps the buffers now, so the finished picture stays in readBuffer
} catch (e) { composer = auroraPass = outputPass = null; }
// Puts the picture that is already finished on the screen once more, which costs next to nothing (see pace.js).
function showAgain() { if (outputPass) outputPass.render(renderer, composer.writeBuffer, composer.readBuffer); }
const phone = () => window.innerWidth < 1000;
const PEEK = 176;        // how much of the sheet shows under the globe on phones
const TIMEBAR = 98;      // height of the time bar on phones
let heroH = 0, lastW = 0, lastH = 0, homeDist = 3.3;

// Drawing resolution. A sharp screen gets up to one and a half pixels per point, but a large window is held to
// about 2.6 million pixels in all: past that the cost keeps growing and the eye gains little.
// If this device cannot keep up, quality steps down (see the frame loop). Each step is [resolution, aurora drawn
// apart at half resolution]: the aurora goes first, since that saves the most for the least visible change.
const SHARP = Math.min(window.devicePixelRatio || 1, 1.5), PIXELS = 2.6e6;
const QUALITY = [[1, false], [1, true], [0.82, true], [0.67, true]];
let quality = 0, finished = false;      // finished: the buffers hold a whole picture at the current size
function applyQuality() {
  const [scale, apart] = QUALITY[quality];
  const fit = Math.max(1, Math.sqrt(PIXELS / Math.max(1, lastW * lastH)));
  const ratio = Math.max(0.75, Math.min(SHARP, fit) * scale);
  if (auroraPass && auroraPass.enabled !== apart) auroraPass.use(apart);
  renderer.setPixelRatio(ratio);
  renderer.setSize(lastW, lastH, false);
  if (composer) { composer.setPixelRatio(ratio); composer.setSize(lastW, lastH); }
  starPx.value = ratio * 1.33;
  finished = false;
}

// The part of the window the globe itself may fill: beside the sheet and above the time bar on wide screens,
// between the top line and the time bar on phones.
function stageBox() {
  const w = lastW || window.innerWidth, h = lastH || window.innerHeight;
  if (phone()) { const top = 52, bottom = heroH - TIMEBAR - 18; return { x: 0, y: top, w, h: Math.max(140, bottom - top) }; }
  const left = 470;
  return { x: left, y: 34, w: Math.max(200, w - left - 40), h: Math.max(200, h - 34 - 106) };
}
// How far back the camera sits by default, so the whole globe fits that box.
function homeDistance() {
  const b = stageBox();
  const d = Math.max(140, phone() ? Math.min(b.w * 0.9, b.h * 0.96) : Math.min(b.w, b.h) * 0.96);
  return Math.sqrt(1 + Math.pow((lastH || window.innerHeight) / (d * Math.tan(camera.fov * Math.PI / 360)), 2));
}
function resize() {
  const w = window.innerWidth, h = window.innerHeight;
  // Phone browsers resize when the address bar slides away: keep the scene steady unless the screen really changed.
  if (phone() && w === lastW && Math.abs(h - lastH) < 170) return;
  lastW = w; lastH = h;
  heroH = phone() ? Math.round(Math.max(h - PEEK, 400)) : 0;
  const root = document.documentElement.style;
  root.setProperty('--hero', heroH + 'px');
  root.setProperty('--scene-h', phone() ? h + 'px' : '100%');
  applyQuality();
  camera.aspect = w / h;
  // Shift the picture so the globe sits in the middle of its box.
  const b = stageBox();
  camera.setViewOffset(w, h, w / 2 - (b.x + b.w / 2), h / 2 - (b.y + b.h / 2), w, h);
  camera.updateProjectionMatrix();
  // A camera resting at its default distance stays at the default for the new shape of the window.
  const before = homeDist;
  homeDist = homeDistance();
  if (Math.abs(camera.position.length() - before) < before * 0.03) camera.position.setLength(homeDist);
  controls.maxDistance = Math.max(7, homeDist * 1.25);
}
window.addEventListener('resize', resize);
resize();

// ---------- Readouts ----------
function sampleGrid(lat, lon) {
  const j = Math.max(0, Math.min(GRID_H - 1, Math.round(lat + 90)));
  const i = ((Math.round(lon) % 360) + 360) % 360;
  return grid[j * GRID_W + i];
}
function skyAt(lat, lon) {
  const elev = Math.asin(Math.max(-1, Math.min(1, toVec(lat, lon).dot(sunDir)))) / DEG;
  if (elev < -12) return { key: 'dark', label: 'dark sky' };
  if (elev < -0.8) return { key: 'twilight', label: 'twilight' };
  return { key: 'day', label: 'daylight' };
}
// The answer for this place right now: a short headline and one sentence of advice.
function verdict(pct, sky, cloud) {
  if (sky.key === 'day') return pct >= 10
    ? ['Hidden by daylight', 'Aurora is active overhead, but it cannot be seen until the sky is dark.']
    : ['Daylight here now', 'Nothing to see until the sky is dark.'];
  const dim = sky.key === 'twilight' ? ' Twilight will wash out the fainter light.' : '';
  // Cloud cover in percent, when the weather forecast has loaded. Overcast hides even a strong display.
  if (cloud != null && cloud >= 88 && pct >= 5) return ['Hidden by cloud', (pct >= 50 ? 'Aurora is likely overhead' : pct >= 20 ? 'There is a fair chance overhead' : 'There is a faint chance overhead') + ', but the sky is overcast.'];
  const gaps = cloud != null && cloud >= 65 && pct >= 5 ? ' Cloud is heavy, so look for gaps.' : '';
  if (gaps) return [pct >= 20 ? 'Worth a look through the gaps' : 'A faint chance through the gaps', (pct >= 50 ? 'Aurora is likely overhead.' : pct >= 20 ? 'A fair chance overhead.' : 'Look low toward the pole for a glow.') + gaps + dim];
  if (pct >= 50) return ['Go outside and look up', 'Aurora is likely overhead right now.' + dim];
  if (pct >= 20) return ['Worth a look right now', 'A fair chance overhead. Get away from city lights.' + dim];
  if (pct >= 5) return ['A faint chance right now', 'Look low toward the pole for a glow.' + dim];
  return ['Quiet right now', 'If the oval is nearby you may still see a glow low on the horizon.' + dim];
}
const SKY_TEXT = { dark: ['Dark', ''], twilight: ['Twilight', 'Too bright for faint aurora'], day: ['Daylight', 'Too bright to see aurora'] };
const SKY_ICON = {
  dark: '<path d="M8.5 3.5c.45 2.9 1.6 4.05 4.5 4.5-2.9.45-4.05 1.6-4.5 4.5-.45-2.9-1.6-4.05-4.5-4.5 2.9-.45 4.05-1.6 4.5-4.5z"/><path d="M14.6 11.6c.25 1.55.85 2.15 2.4 2.4-1.55.25-2.15.85-2.4 2.4-.25-1.55-.85-2.15-2.4-2.4 1.55-.25 2.15-.85 2.4-2.4z"/>',
  twilight: '<path d="M2.5 14.5h15"/><path d="M6 14.5a4 4 0 0 1 8 0"/><path d="M10 7.2V5.4M4.9 9.4 3.6 8.1M15.1 9.4l1.3-1.3"/>',
  day: '<circle cx="10" cy="10" r="3.4"/><path d="M10 2.6v1.7M10 15.7v1.7M2.6 10h1.7M15.7 10h1.7M4.8 4.8 6 6M14 14l1.2 1.2M15.2 4.8 14 6M6 14l-1.2 1.2"/>',
};
// A chance as a colour, on the same scale as the glow on the globe and the meter on the sheet.
const CHANCE_STOPS = [[0, 93, 242, 166, 0.22], [34, 93, 242, 166, 1], [62, 212, 245, 94, 1], [100, 255, 114, 198, 1]];
function chanceColor(pct) {
  pct = Math.max(0, Math.min(100, pct));
  let i = 1; while (i < CHANCE_STOPS.length - 1 && pct > CHANCE_STOPS[i][0]) i++;
  const a = CHANCE_STOPS[i - 1], b = CHANCE_STOPS[i], k = (pct - a[0]) / (b[0] - a[0]), mix = n => a[n] + (b[n] - a[n]) * k;
  return 'rgba(' + Math.round(mix(1)) + ',' + Math.round(mix(2)) + ',' + Math.round(mix(3)) + ',' + mix(4).toFixed(2) + ')';
}
const fmtCoords = (lat, lon) => Math.abs(lat).toFixed(2) + '° ' + (lat >= 0 ? 'N' : 'S') + ', ' + Math.abs(lon).toFixed(2) + '° ' + (lon >= 0 ? 'E' : 'W');

let haveGrid = false;
function setPin(lat, lon) {
  const v = toVec(lat, lon, 1.035);
  pinMarker.position.copy(v);
  pinMarker.lookAt(v.clone().multiplyScalar(2));
  pinMarker.visible = true;
}
function renderPin() { renderPlaces(); }
// ---------- Sighting prediction ----------
// Inputs: NOAA's 3-hourly Kp forecast (about 3 days), its 27-day outlook (largest Kp per day),
// the place's geomagnetic latitude, and whether the sun is far enough below its horizon.
let kpForecast = [], outlook = [];
const MAG_POLE = { lat: 80.8, lon: -72.7 };           // geomagnetic north pole, 2025 epoch
function geomagLat(lat, lon) {
  const a = lat * DEG, b = MAG_POLE.lat * DEG;
  return Math.asin(Math.sin(a) * Math.sin(b) + Math.cos(a) * Math.cos(b) * Math.cos((lon - MAG_POLE.lon) * DEG)) / DEG;
}
// Kp at which the oval's edge reaches overhead (NOAA's rule of thumb: 66.5° at Kp 0, about 2° further per step).
const kpOverhead = mlat => Math.max(0, (66.5 - Math.abs(mlat)) / 2.05);
function sunElevation(lat, lon, date) {
  const s = subsolar(date);
  return Math.asin(Math.max(-1, Math.min(1, toVec(lat, lon).dot(toVec(s.lat, s.lon))))) / DEG;
}
const STEP = 15 * 60000, DARK_BELOW = -10;
function predict(lat, lon, now) {
  const mlat = Math.abs(geomagLat(lat, lon)), ko = kpOverhead(mlat);
  // Inside the polar cap the oval sits toward the equator, so a bigger storm does not improve the view.
  const cap = mlat > 72 ? 2 : 4;
  const level = kp => { const m = kp - ko; return Math.min(cap, m >= 2 ? 4 : m >= 1 ? 3 : m >= 0 ? 2 : m >= -1.5 ? 1 : 0); };
  now = Math.floor(now / STEP) * STEP;
  // Nights are counted from one local solar noon to the next, so a polar night still splits into days.
  const noon = ((((12 - lon / 15) % 24) + 24) % 24) * 3600000;
  const night = t => Math.floor((t - noon) / 86400000);
  const dark = t => sunElevation(lat, lon, new Date(t)) < DARK_BELOW;
  const out = { ko, list: [], best: null, anyDark: false, peakKp: 0, horizonDays: 0 };
  const rows = kpForecast.filter(r => r.t && r.kp != null).sort((a, b) => a.t - b.t);
  const windows = [];
  let end = now;
  if (rows.length) {
    end = rows[rows.length - 1].t.getTime() + 3 * 3600000;
    let cur = null, i = 0;
    for (let t = now; t < end; t += STEP) {
      while (i + 1 < rows.length && rows[i + 1].t <= t) i++;
      if (rows[i].t > t) continue;
      const isDark = dark(t), lv = isDark ? level(rows[i].kp) : 0;
      if (isDark) { out.anyDark = true; out.peakKp = Math.max(out.peakKp, rows[i].kp); }
      if (cur && night(t) !== night(cur.start)) { windows.push(cur); cur = null; }
      if (lv > 0) {
        if (!cur) cur = { start: t, end: t + STEP, lv, kp: rows[i].kp, src: 'forecast' };
        else { cur.end = t + STEP; if (lv > cur.lv) cur.lv = lv; cur.kp = Math.max(cur.kp, rows[i].kp); }
      } else if (cur) { windows.push(cur); cur = null; }
    }
    if (cur) windows.push(cur);
  }
  // Beyond the 3-day forecast: one night per outlook day, centred on local solar midnight.
  const later = [];
  for (const d of outlook) {
    const centre = Math.round((d.t.getTime() + ((((-lon / 15) % 24) + 24) % 24) * 3600000) / STEP) * STEP;
    if (centre - 12 * 3600000 < end) continue;
    let best = null, cur = null;
    for (let t = centre - 12 * 3600000; t < centre + 12 * 3600000; t += STEP) {
      if (dark(t)) { if (!cur) cur = { start: t, end: t + STEP }; else cur.end = t + STEP; }
      else if (cur) { if (!best || cur.end - cur.start > best.end - best.start) best = cur; cur = null; }
    }
    if (cur && (!best || cur.end - cur.start > best.end - best.start)) best = cur;
    if (!best) continue;
    out.anyDark = true; out.peakKp = Math.max(out.peakKp, d.kp);
    const lv = level(d.kp);
    if (lv > 0) later.push({ ...best, lv, kp: d.kp, src: 'outlook' });
  }
  out.horizonDays = Math.max(3, Math.round(((outlook.length ? outlook[outlook.length - 1].t.getTime() + 86400000 : end) - now) / 86400000));
  out.list = windows.filter(w => w.end - w.start >= 2 * STEP).slice(0, 3);
  for (const w of later) { if (out.list.length >= 3) break; out.list.push(w); }
  const top = Math.max(0, ...out.list.map(w => w.lv));
  for (const w of later) if (!out.list.includes(w) && w.lv > top && (!out.best || w.lv > out.best.lv || (w.lv === out.best.lv && w.kp > out.best.kp))) out.best = w;
  return out;
}
const RATING = ['', 'Possible, low toward the pole', 'Possible overhead', 'Good chance', 'Strong chance'];
const RATE_SHORT = ['', 'Faint', 'Possible', 'Good', 'Strong'];

// ---------- Place spotlight and picker ----------
let selected = null;   // { name, country, lat, lon, tz, kind: 'place' | 'pin' }
try {
  const saved = JSON.parse(localStorage.getItem('aurora-place') || 'null');
  const c = saved && CITIES.find(c => c.name === saved.name && c.country === saved.country);
  if (c) selected = { ...c, kind: 'place' };
  else if (saved && isFinite(saved.lat) && isFinite(saved.lon) && saved.tz) selected = { name: saved.name, country: saved.country, lat: saved.lat, lon: saved.lon, tz: saved.tz, kind: 'place' };
} catch (e) {}
function nearestCity(lat, lon) {
  const v = toVec(lat, lon); let best = null, bestDot = -2;
  for (const c of CITIES) {
    if (Math.abs(c.lat - lat) > 25) continue;
    const d = v.dot(c.vec || (c.vec = toVec(c.lat, c.lon)));
    if (d > bestDot) { bestDot = d; best = c; }
  }
  return best ? { city: best, km: Math.acos(Math.min(1, bestDot)) * 6371 } : null;
}
function placeFromPin(lat, lon) {
  const n = nearestCity(lat, lon);
  if (!n) return { name: 'Open water', country: 'No city within reach', lat, lon, tz: null, kind: 'pin' };
  const km = Math.round(n.km / 10) * 10;
  if (n.km <= 40) return { name: n.city.name, country: n.city.country, lat, lon, tz: n.city.tz, kind: 'pin' };
  if (n.km <= 500) return { name: 'Near ' + n.city.name, country: n.city.country + ', ' + km + ' km away', lat, lon, tz: n.city.tz, kind: 'pin' };
  return { name: 'Remote spot', country: km.toLocaleString() + ' km from ' + n.city.name + ', ' + n.city.country, lat, lon, tz: null, kind: 'pin' };
}
function choose(place, fly) {
  selected = place;
  try { if (place.kind === 'place') localStorage.setItem('aurora-place', JSON.stringify({ name: place.name, country: place.country, lat: place.lat, lon: place.lon, tz: place.tz })); } catch (e) {}
  closePicker();
  setPin(place.lat, place.lon);
  if (fly) flyTo(place.lat, place.lon);
  renderSpot();
  renderPlaces();
  fire('place', selected);
}
function renderSpot() {
  if (!selected) return;
  $('placeName').textContent = selected.name;
  $('placeName').classList.toggle('long', selected.name.length > 14);
  $('placeCountry').textContent = selected.country;
  $('placeCoords').textContent = fmtCoords(selected.lat, selected.lon);
  $('tagName').textContent = selected.name;
}

// The picker: popular aurora spots ranked by tonight's odds, or a search across every city.
let pickerRows = [], pickerActive = 0;
const oddsAt = c => haveGrid ? { pct: sampleGrid(c.lat, c.lon), day: skyAt(c.lat, c.lon).key === 'day' } : null;
function searchCities(q) {
  const starts = [], inside = [];
  for (const c of CITIES) {
    const i = c.key.indexOf(q);
    if (i === 0) starts.push(c); else if (i > 0) inside.push(c);
    if (starts.length >= 8) break;
  }
  return starts.concat(inside).slice(0, 8);
}
function renderPicker() {
  const q = fold($('placeSearch').value.trim());
  if (q) { pickerRows = searchCities(q); $('pickerLabel').textContent = pickerRows.length ? 'Cities' : 'No city found'; }
  else {
    pickerRows = POPULAR.map(c => ({ c, o: oddsAt(c) })).sort((a, b) => a.o ? (b.o.pct - (b.o.day ? 1000 : 0)) - (a.o.pct - (a.o.day ? 1000 : 0)) : 0).map(r => r.c);
    $('pickerLabel').textContent = haveGrid ? 'Popular aurora spots, best odds first' : 'Popular aurora spots';
  }
  pickerActive = Math.min(pickerActive, Math.max(0, pickerRows.length - 1));
  const list = $('placeList');
  if (!pickerRows.length) { const li = document.createElement('li'); li.className = 'empty'; li.textContent = 'Try another spelling, or tap the globe to drop a pin.'; list.replaceChildren(li); return; }
  list.replaceChildren(...pickerRows.map((c, i) => {
    const li = document.createElement('li'); li.setAttribute('role', 'option');
    li.setAttribute('aria-selected', String(!!selected && selected.kind === 'place' && selected.name === c.name && selected.country === c.country));
    if (i === pickerActive) li.className = 'active';
    const n = document.createElement('span'); n.className = 'n'; n.textContent = c.name;
    const k = document.createElement('span'); k.className = 'c'; k.textContent = c.country;
    li.append(n, k);
    const o = oddsAt(c);
    if (o) { const p = document.createElement('span'); p.className = 'p' + (o.pct >= 20 && !o.day ? ' good' : ''); p.textContent = Math.round(o.pct) + '%'; if (!o.day && o.pct >= 1) p.style.setProperty('--c', chanceColor(o.pct)); li.append(p); }
    li.addEventListener('click', () => choose({ ...c, kind: 'place' }, true));
    li.addEventListener('pointermove', () => { if (pickerActive !== i) { pickerActive = i; list.querySelectorAll('li').forEach((el, j) => el.classList.toggle('active', j === i)); } });
    return li;
  }));
}
// On phones the picker takes the whole screen, sized to what the keyboard leaves visible.
const fitPicker = () => { if (window.visualViewport) $('picker').style.setProperty('--vvh', window.visualViewport.height + 'px'); };
if (window.visualViewport) window.visualViewport.addEventListener('resize', fitPicker);
function openPicker() {
  loadCities();
  fitPicker();
  $('picker').hidden = false; $('placeBtn').setAttribute('aria-expanded', 'true');
  document.documentElement.classList.add('picking');
  $('placeSearch').value = ''; pickerActive = 0; renderPicker();
  $('placeSearch').focus({ preventScroll: true });
}
function closePicker() {
  $('picker').hidden = true; $('placeBtn').setAttribute('aria-expanded', 'false');
  document.documentElement.classList.remove('picking');
}
$('pickerClose').addEventListener('click', () => { closePicker(); $('placeBtn').focus({ preventScroll: true }); });
$('placeBtn').addEventListener('click', () => $('picker').hidden ? openPicker() : closePicker());
$('placeSearch').addEventListener('input', () => { pickerActive = 0; renderPicker(); });
$('placeSearch').addEventListener('keydown', e => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    pickerActive = (pickerActive + (e.key === 'ArrowDown' ? 1 : -1) + pickerRows.length) % Math.max(1, pickerRows.length);
    renderPicker();
    const el = $('placeList').children[pickerActive]; if (el) el.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter' && pickerRows[pickerActive]) { e.preventDefault(); choose({ ...pickerRows[pickerActive], kind: 'place' }, true); $('placeBtn').focus(); }
  else if (e.key === 'Escape') { closePicker(); $('placeBtn').focus(); }
});
document.addEventListener('pointerdown', e => { if (!$('picker').hidden && !e.target.closest('.place-wrap')) closePicker(); });

function zoned(tz) {
  const make = opts => { try { return new Intl.DateTimeFormat([], { ...opts, timeZone: tz || undefined }); } catch (e) { return new Intl.DateTimeFormat([], opts); } };
  const wd = make({ weekday: 'short' }), dn = make({ day: 'numeric' }), hm = make({ hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }), time = make({ hour: 'numeric', minute: '2-digit' });
  return {
    day: make({ weekday: 'short', day: 'numeric', month: 'short' }), time,
    short: t => wd.format(t) + ' ' + dn.format(t),
    // a clock time without the empty minutes, where the clock is a 12-hour one: 5 PM, 8:45 AM
    brief: t => { const s = time.format(t); return /m\b/i.test(s) ? s.replace(':00', '') : s; },
    // hours since local midnight, as a number
    clock: t => { const p = hm.formatToParts(t), get = k => +p.find(x => x.type === k).value; return (get('hour') % 24) + get('minute') / 60; },
  };
}
// The night bars share one scale: 3 PM on the left to 11 AM the next morning on the right.
const AXIS_FROM = 15, AXIS_HOURS = 20;
const hourLabel = h => new Intl.DateTimeFormat([], { hour: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(2024, 0, 1, h)));
function renderPlaces() {
  if (!haveGrid) return;
  if (!selected) {
    // First visit: start on the popular spot with the best odds under a dark sky right now.
    const ranked = POPULAR.map(c => ({ c, o: oddsAt(c) })).sort((a, b) => (b.o.pct - (b.o.day ? 1000 : 0)) - (a.o.pct - (a.o.day ? 1000 : 0)));
    selected = { ...ranked[0].c, kind: 'place' };
    setPin(selected.lat, selected.lon);
  }
  renderSpot();
  if (!$('picker').hidden) renderPicker();
  const pct = sampleGrid(selected.lat, selected.lon), sky = skyAt(selected.lat, selected.lon);
  $('nowPct').textContent = Math.round(pct) + '%';
  $('nowFill').style.setProperty('--p', (Math.max(0, Math.min(100, pct)) / 100).toFixed(3));
  const cloudNow = SHARED.clouds ? SHARED.clouds.coverAt(selected.lat, selected.lon, Date.now()) : null;
  const [head, advice] = verdict(pct, sky, cloudNow);
  $('nowHead').textContent = head;
  $('nowText').textContent = advice;
  // The sheet takes on a little green when there is aurora to be seen from here.
  document.documentElement.style.setProperty('--glow', sky.key === 'day' || cloudNow >= 88 ? '0' : Math.min(1, pct / 45).toFixed(2));
  $('skyHead').textContent = SKY_TEXT[sky.key][0];
  $('skyText').textContent = SKY_TEXT[sky.key][1];
  $('skyRow').classList.toggle('warn', sky.key !== 'dark');
  if ($('skyIcon').dataset.key !== sky.key) { $('skyIcon').dataset.key = sky.key; $('skyIcon').innerHTML = SKY_ICON[sky.key]; }
  const now = Date.now(), f = zoned(selected.tz), r = predict(selected.lat, selected.lon, now);
  $('tzNote').textContent = selected.tz ? 'Local time there' : 'Your time';
  const ol = $('windows'), ahead = $('aheadNote');
  const message = text => { const li = document.createElement('li'); li.className = 'note'; li.textContent = text; ol.replaceChildren(li); };
  ahead.hidden = true;
  if (!kpForecast.length && !outlook.length) return message('NOAA\'s Kp forecast is not available right now, so no prediction can be made.');
  if (!r.anyDark) return message('The sky here does not get dark enough over the forecast period (midnight sun), so the aurora cannot be seen.');
  if (!r.list.length) {
    const need = Math.max(0, Math.ceil(r.ko - 1.5));
    return message(need > 9
      ? 'The aurora almost never reaches this far from the magnetic pole. Even the strongest storm on the Kp scale would leave it below the horizon here.'
      : 'No sighting is expected in the next ' + r.horizonDays + ' days. This place needs Kp ' + need + ' or higher, and the forecast peaks at Kp ' + Math.round(r.peakKp) + '.');
  }
  const rows = r.list.map(w => {
    const li = document.createElement('li'); li.className = 'win';
    // The night in progress also has a live reading: let it pull the forecast rating up or down a step.
    let lv = w.lv, liveNote = null;
    if (w.start <= now && w.src !== 'outlook') {
      const cap = pct < 5 ? 2 : pct < 20 ? 3 : 4, floor = pct >= 50 ? 4 : pct >= 20 ? 3 : 0;
      if (lv > cap) { lv = cap; liveNote = 'quieter than forecast so far'; }
      else if (lv < floor) { lv = floor; liveNote = 'stronger than forecast'; }
    }
    const allDay = w.end - w.start >= 23.5 * 3600000;
    const day = document.createElement('b'); day.className = 'day'; day.textContent = w.start <= now ? 'Tonight' : f.short(w.start);
    // Where this night's dark hours fall on the shared evening-to-morning scale.
    const bar = document.createElement('span'); bar.className = 'bar'; bar.setAttribute('aria-hidden', 'true');
    const fill = document.createElement('i'); fill.className = 'l' + lv + (w.src === 'outlook' ? ' far' : '');
    let a = f.clock(w.start) - AXIS_FROM; if (a < -4) a += 24;
    const from = allDay ? 0 : Math.max(0, Math.min(1, a / AXIS_HOURS)), to = allDay ? 1 : Math.max(0, Math.min(1, (a + (w.end - w.start) / 3600000) / AXIS_HOURS));
    fill.style.left = (from * 100).toFixed(1) + '%'; fill.style.right = ((1 - to) * 100).toFixed(1) + '%';
    bar.append(fill);
    const rate = document.createElement('span'); rate.className = 'rate'; rate.textContent = RATE_SHORT[lv];
    // One line under the bar: the hours, then the one thing most worth knowing about that night.
    const notes = HOOKS.windowNote.map(f => { try { return f(w, selected); } catch (e) { return null; } }).filter(Boolean).map(n => typeof n === 'string' ? { text: n, weight: 1 } : n);
    if (liveNote) notes.push({ text: liveNote, weight: 4 });
    notes.sort((x, y) => y.weight - x.weight);
    const parts = [allDay ? 'Dark all day' : (w.start <= now ? 'Now' : f.brief(w.start)) + ' to ' + f.brief(w.end)];
    if (lv === 1) parts.push('low toward the pole');
    if (w.src === 'outlook') parts.push('long-range outlook');
    if (notes.length && parts.length < 3) parts.push(notes[0].text);
    const when = document.createElement('span'); when.className = 'when'; when.textContent = parts.join(', ');
    li.title = RATING[lv] + ', Kp ' + Math.round(w.kp) + ' expected' + notes.slice(1).map(n => '. ' + n.text.charAt(0).toUpperCase() + n.text.slice(1)).join('');
    li.append(day, bar, rate, when);
    return li;
  });
  const axis = document.createElement('li'); axis.className = 'axis'; axis.setAttribute('aria-hidden', 'true');
  const scale = document.createElement('div');
  for (const h of [18, 0, 6]) { const s = document.createElement('span'); s.style.left = (((h - AXIS_FROM + 24) % 24) / AXIS_HOURS * 100) + '%'; s.textContent = hourLabel(h); scale.append(s); }
  axis.append(scale);
  ol.replaceChildren(...rows, axis);
  if (r.best) { ahead.hidden = false; ahead.textContent = 'Strongest night ahead: ' + f.day.format(r.best.start) + ', when Kp ' + Math.round(r.best.kp) + ' is expected (' + RATING[r.best.lv].toLowerCase() + ').'; }
}
if (selected) { setPin(selected.lat, selected.lon); renderSpot(); }
function applyForecast(json, text) {
  kpForecast = rowsOf(json).map(r => ({ t: parseTime(pick(r, 'time_tag')), kp: num(pick(r, 'kp')) })).filter(r => r.t && r.kp != null);
  outlook = [];
  for (const m of String(text || '').matchAll(/^(\d{4}) (\w{3}) (\d{1,2})\s+\d+\s+\d+\s+(\d+)\s*$/gm)) {
    const t = new Date(m[3] + ' ' + m[2] + ' ' + m[1] + ' 00:00:00 UTC');
    if (!isNaN(t)) outlook.push({ t, kp: +m[4] });
  }
}

// ---------- NOAA parsing (accepts both header-row arrays and arrays of objects) ----------
function rowsOf(json) {
  if (json && !Array.isArray(json) && typeof json === 'object') json = [json];
  if (!Array.isArray(json) || !json.length) return [];
  if (Array.isArray(json[0])) {
    const head = json[0].map(String);
    return json.slice(1).map(r => Object.fromEntries(head.map((h, i) => [h, r[i]])));
  }
  return json;
}
function pick(row, ...names) {
  const keys = Object.keys(row);
  for (const n of names) { const k = keys.find(k => k.toLowerCase() === n); if (k != null && row[k] != null && row[k] !== '') return row[k]; }
  return null;
}
function parseTime(s) {
  if (!s) return null;
  let t = String(s).trim().replace(' ', 'T');
  if (!/[zZ]|[+-]\d\d:?\d\d$/.test(t)) t += 'Z';
  const d = new Date(t);
  return isNaN(d) ? null : d;
}
const num = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };
const clock = d => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

// What the globe draws. Pass a 360 x 181 Float32Array (percent, row 0 = 90°S, column 0 = 0°E)
// to show something other than the live forecast, or null to return to live.
let shownGrid = null;
function showGrid(arr) {
  shownGrid = arr || null;
  const src = shownGrid || grid;
  let reach = 0;
  for (let k = 0; k < src.length; k++) {
    const v = Math.max(0, Math.min(100, src[k]));
    gridPixels[k * 4] = v; gridPixels[k * 4 + 3] = 255;
    if (v >= 2) reach = Math.max(reach, 90 - Math.abs(((k / GRID_W) | 0) - 90));      // below 2% nothing is drawn
  }
  auroraTex.needsUpdate = true;
  fitAuroraCaps(reach);
}
function applyOvation(json) {
  const coords = json && json.coordinates;
  if (!Array.isArray(coords)) throw new Error('Unexpected aurora forecast format');
  grid.fill(0);
  for (const c of coords) {
    // NOAA's file carries a stray faint row along the equator. Aurora is never overhead within 20° of it.
    if (Math.abs(c[1]) < 20) continue;
    const i = ((Math.round(c[0]) % 360) + 360) % 360, j = Math.round(c[1] + 90);
    if (j >= 0 && j < GRID_H) grid[j * GRID_W + i] = c[2] || 0;
  }
  showGrid(shownGrid);
  haveGrid = true;
  return parseTime(json['Forecast Time']) || parseTime(json['Observation Time']);
}
const KP_LABELS = ['Quiet', 'Quiet', 'Quiet', 'Unsettled', 'Active', 'G1 minor storm', 'G2 moderate storm', 'G3 strong storm', 'G4 severe storm', 'G5 extreme storm'];
function applyKp(json, nowJson) {
  const rows = rowsOf(json).map(r => ({ t: parseTime(pick(r, 'time_tag', 'time')), kp: num(pick(r, 'kp', 'kp_index')) }))
    .filter(r => r.kp != null);
  // The one-minute feed gives the current estimate; the three-hourly feed gives the history.
  const live = rowsOf(nowJson).map(r => ({ t: parseTime(pick(r, 'time_tag')), kp: num(pick(r, 'estimated_kp', 'kp_index')) })).filter(r => r.kp != null);
  if (!rows.length && !live.length) throw new Error('No Kp values');
  const last = live.length ? live[live.length - 1] : rows[rows.length - 1];
  $('kpValue').textContent = last.kp.toFixed(1);
  $('kpLabel').textContent = KP_LABELS[Math.max(0, Math.min(9, Math.floor(last.kp)))];
  $('kpSub').textContent = last.kp >= 5 ? 'Aurora can spread far from the poles' : last.kp >= 4 ? 'A good night at high latitudes' : 'Aurora stays close to the poles';
  // Nine segments, one per step of the Kp scale; the storm levels (5 and up) fill in violet.
  [...$('kpScale').children].forEach((seg, i) => seg.style.setProperty('--f', Math.max(0, Math.min(1, last.kp - i)).toFixed(2)));
}
function lastRow(json, ...names) {
  const rows = rowsOf(json);
  for (let i = rows.length - 1; i >= 0; i--) { const v = num(pick(rows[i], ...names)); if (v != null) return v; }
  return null;
}
function applyWind(wind, mag) {
  const speed = wind && lastRow(wind, 'proton_speed', 'speed', 'windspeed');
  const bz = mag && lastRow(mag, 'bz_gsm', 'bz'), bt = mag && lastRow(mag, 'bt');
  $('swSpeed').textContent = speed != null ? Math.round(speed) : '–';
  $('swBt').textContent = bt != null ? bt.toFixed(0) : '–';
  $('swBz').textContent = bz != null ? (bz > 0 ? '+' : bz < 0 ? '\u2212' : '') + Math.abs(bz).toFixed(0) : '–';
  $('swNote').hidden = bz == null;
  if (bz != null) $('swNote').textContent = bz <= -3 ? 'Bz is pointing south, which feeds the aurora.' : bz < 0 ? 'Bz is slightly south. Conditions are mildly favourable.' : 'Bz is not pointing south, which holds the aurora back.';
}

// ---------- Refresh loop ----------
let readyFired = false;
let forecastTime = null, loadedAt = null, lastError = null, timer = null, loading = false;
let snapshotAt = null;
async function getJson(url) {
  const res = await fetch(url + '?t=' + Date.now(), { cache: 'no-store', signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error('NOAA answered ' + res.status);
  return res.json();
}
async function getText(url) {
  const res = await fetch(url + '?t=' + Date.now(), { cache: 'no-store', signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error('NOAA answered ' + res.status);
  return res.text();
}
async function refresh() {
  if (loading) return;
  loading = true;
  clearTimeout(timer);
  let [ov, kp, kpNow, wind, mag, fc, ol] = await Promise.allSettled([getJson(URLS.ovation), getJson(URLS.kp), getJson(URLS.kpNow), getJson(URLS.wind), getJson(URLS.mag), getJson(URLS.kpForecast), getText(URLS.outlook)]);
  snapshotAt = null;
  if (ov.status !== 'fulfilled') {
    // Hosted copies of this page cannot call NOAA, so they carry a saved snapshot beside the page.
    try {
      const s = await getJson('data/snapshot.json');
      const ok = value => ({ status: 'fulfilled', value });
      [ov, kp, kpNow, wind, mag, fc, ol] = [ok(s.ovation), ok(s.kp), ok(s.kpNow), ok(s.wind), ok(s.mag), ok(s.kpForecast), ok(s.outlook)];
      snapshotAt = parseTime(s.fetched);
    } catch (e) { /* no snapshot: report the NOAA failure below */ }
  }
  try { applyForecast(fc.status === 'fulfilled' ? fc.value : [], ol.status === 'fulfilled' ? ol.value : ''); }
  catch (e) { console.warn('Kp forecast failed', e); }
  try {
    if (ov.status !== 'fulfilled') throw ov.reason;
    forecastTime = applyOvation(ov.value);
    loadedAt = new Date();
    lastError = null;
    renderPlaces(); renderPin();
  } catch (e) {
    lastError = e;
    console.warn('Aurora forecast failed', e);
  }
  try { applyKp(kp.status === 'fulfilled' ? kp.value : [], kpNow.status === 'fulfilled' ? kpNow.value : []); }
  catch (e) { console.warn('Kp failed', e); if ($('kpValue').textContent === '–') $('kpLabel').textContent = 'Kp is unavailable right now'; }
  try { applyWind(wind.status === 'fulfilled' ? wind.value : null, mag.status === 'fulfilled' ? mag.value : null); }
  catch (e) { console.warn('Solar wind failed', e); }
  loading = false;
  renderStatus();
  if (haveGrid && !readyFired) { readyFired = true; paceFrom = performance.now() + 6000; setTimeout(loadCities, 3000); fire('ready'); fire('place', selected); }
  fire('data');
  timer = setTimeout(refresh, lastError ? RETRY_MS : REFRESH_MS);
  $('dataNote').textContent = snapshotAt ? 'shown here from a saved snapshot, because this hosted page cannot call NOAA itself.' : 'looks 30 to 90 minutes ahead and reloads every 5 minutes.';
}
// The pill at the top right says what the globe is showing; its tooltip gives the detail.
function renderStatus() {
  // "more" is detail that only wide screens have room for.
  const set = (kind, text, title, more) => {
    $('statusDot').className = 'dot' + (kind ? ' ' + kind : '');
    $('statusText').textContent = text;
    if (more) { const extra = document.createElement('span'); extra.className = 'status-more'; extra.textContent = more; $('statusText').append(extra); }
    $('statusBtn').title = title;
  };
  if (lastError) return set('error', loadedAt ? 'Not updating' : 'No connection', 'Cannot reach NOAA right now. ' + (loadedAt ? 'Showing the forecast loaded at ' + clock(loadedAt) + '. ' : 'Check your connection. ') + 'Trying again every minute.');
  if (!loadedAt) return;
  if (snapshotAt) {
    const h = (Date.now() - snapshotAt) / 3600000;
    const age = h < 1 ? Math.max(1, Math.round(h * 60)) + ' min' : h < 48 ? Math.round(h) + ' h' : Math.round(h / 24) + ' days';
    return set('error', 'Saved copy', 'Not live. This is a snapshot from ' + snapshotAt.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + '.', ', ' + age + ' old');
  }
  const mins = Math.floor((Date.now() - loadedAt) / 60000);
  set('live', 'Live', 'Live from NOAA, updated ' + (mins < 1 ? 'just now' : mins + ' min ago') + '. Click to reload.');
}
function setViewTime(date) {
  viewOverride = date || null;
  tickSun();
  // The sun moves at once; the heavier readouts that follow the time catch up at most five times a second,
  // so playing through time stays smooth and taps are not held up.
  const since = performance.now() - timeFired;
  clearTimeout(timeTimer);
  if (since >= 200) { timeFired = performance.now(); fire('time', viewTime()); }
  else timeTimer = setTimeout(() => { timeFired = performance.now(); fire('time', viewTime()); }, 200 - since);
}
let timeFired = -1e9, timeTimer = 0;
function tickSun() {
  const s = subsolar(viewTime());
  sunDir.copy(toVec(s.lat, s.lon).normalize());
  return s;
}
setInterval(() => { tickSun(); renderStatus(); renderPlaces(); if (isLive()) fire('time', viewTime()); fire('minute'); }, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && loadedAt && Date.now() - loadedAt > REFRESH_MS) refresh(); });

// ---------- Interaction ----------
$('btnNorth').addEventListener('click', () => flyTo(72, tickSun().lon + 180));
$('btnSouth').addEventListener('click', () => flyTo(-72, tickSun().lon + 180));
$('btnSpin').addEventListener('click', e => { controls.autoRotate = !controls.autoRotate; e.currentTarget.setAttribute('aria-pressed', String(controls.autoRotate)); });
$('statusBtn').addEventListener('click', () => { if (loading) return; $('statusText').textContent = 'Reloading'; refresh(); });

const raycaster = new THREE.Raycaster();
let down = null;
canvas.addEventListener('pointerdown', e => { down = { x: e.clientX, y: e.clientY }; });
canvas.addEventListener('pointerup', e => {
  if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) return;
  const r = canvas.getBoundingClientRect();
  raycaster.setFromCamera(new THREE.Vector2((e.clientX - r.left) / r.width * 2 - 1, -(e.clientY - r.top) / r.height * 2 + 1), camera);
  const hit = raycaster.intersectObject(earth)[0];
  if (hit) { loadCities(); const { lat, lon } = toLatLon(hit.point); choose(placeFromPin(lat, lon), false); }
});


// ---------- Start ----------
resize();
{
  // Open looking down on the night side of the Arctic, where the lights are visible.
  const s = tickSun();
  camera.position.copy(toVec(62, s.lon + 180).multiplyScalar(homeDistance()));
  controls.update();
}
const t0 = performance.now(); let lastFrame = 0;
// Keeping the work down: at most 60 pictures a second, half that while the page is being scrolled over the globe,
// and none while the sheet or the ground view covers it.
let lastDraw = 0, scrolling = 0, skipNext = false;
window.addEventListener('scroll', () => { scrolling = performance.now() + 180; }, { passive: true });
// If the device cannot hold about 45 pictures a second, quality steps down (see pace.js and QUALITY). It starts
// a few seconds after the first data arrives, once loading has settled.
const pacer = createPacer(QUALITY.length, n => { quality = n; applyQuality(); });
if (navigator.webdriver) pacer.stop();
let paceFrom = Infinity;
function frame() {
  const nowMs = performance.now();
  if (nowMs - lastDraw < 10) return;
  const gap = (nowMs - lastDraw) / 1000;
  lastDraw = nowMs;
  const small = phone();
  const covered = small && window.scrollY >= heroH - 2;
  const ground = !!(SHARED.ground && SHARED.ground.isOpen());
  const seconds = (nowMs - t0) / 1000;
  fire('frame', seconds, seconds - lastFrame); lastFrame = seconds;
  let hold = false;
  if (covered && !ground) { pacer.reset(); return; }
  if (small && nowMs < scrolling) { pacer.reset(); skipNext = !skipNext; if (skipNext) return; }
  else if (!finished) pacer.reset();      // the size or the quality has just changed
  else if (!ground && nowMs >= paceFrom) hold = pacer.tick(gap);
  auroraUniforms.time.value = reducedMotion ? 0 : seconds;
  if (flyTarget) {
    const dist = camera.position.length();
    const dir = camera.position.clone().normalize();
    const angle = dir.angleTo(flyTarget);
    if (angle < 0.004) flyTarget = null;
    else {
      const q = new THREE.Quaternion().setFromUnitVectors(dir, flyTarget);
      // the same glide whatever the screen's refresh rate
      dir.applyQuaternion(new THREE.Quaternion().slerp(q, reducedMotion ? 1 : 1 - Math.pow(0.92, Math.min(gap, 0.1) * 60)));
      camera.position.copy(dir.multiplyScalar(dist));
    }
  }
  controls.update();
  // Pin pulse and the label that follows it
  const tag = $('tag');
  if (pinMarker.visible) {
    const phase = reducedMotion ? 0.4 : (performance.now() / 2600) % 1;
    pinPulse.scale.setScalar(1 + phase * 2.2);
    pinPulse.material.opacity = 0.75 * (1 - phase);
    const facing = pinMarker.position.clone().normalize().dot(camera.position.clone().normalize());
    const p = pinMarker.position.clone().project(camera);
    tag.hidden = false;
    tag.style.opacity = facing > 1 / camera.position.length() + 0.04 ? 1 : 0;
    tag.style.transform = 'translate(' + ((p.x * 0.5 + 0.5) * window.innerWidth).toFixed(1) + 'px,' + ((-p.y * 0.5 + 0.5) * window.innerHeight).toFixed(1) + 'px) translateY(-50%)';
  } else tag.hidden = true;
  if (ground) return;
  if (hold) return showAgain();
  if (composer) composer.render(); else renderer.render(scene, camera);
  finished = true;
}
renderer.setAnimationLoop(frame);
refresh();

// ---------- For the feature modules ----------
function set_flyTarget(v) { flyTarget = v; }
function set_down(v) { down = v; }
export { $, DEG, HOOKS, MAG_POLE, SHARED, SMALL, camera, canvas, controls, down, flyTarget, geomagLat, grid, gridPixels, haveGrid, homeDistance, isLive, kpForecast, reducedMotion, renderPlaces, renderer, scene, selected, setViewTime, showGrid, shownGrid, snapshotAt, subsolar, sunDir, sunElevation, tickSun, toVec, viewTime, zoned, set_flyTarget, set_down };
