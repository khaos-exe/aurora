import { $, HOOKS, SHARED, camera, canvas, controls, down, flyTarget, haveGrid, homeDistance, reducedMotion, selected, subsolar, tickSun, set_flyTarget, set_down } from '../core.js';

// Opening flight: the page starts far out in space, drifts while the first forecast loads,
// then makes one slow arcing approach to tonight's view over the selected place.
// Plays once per browser session, never with #nointro, and not at all with reduced motion.
const body = document.body;
const DESKTOP = window.innerWidth >= 1000;
let seen = false;
try { seen = sessionStorage.getItem('aurora-intro') === '1'; } catch (e) {}
const play = !reducedMotion && !seen && location.hash !== '#nointro';
body.classList.add('intro-set');
SHARED.intro = { playing: play };

if (play) {
  try { sessionStorage.setItem('aurora-intro', '1'); } catch (e) {}
  body.classList.add('intro-hold');

  const R = Math.PI / 180;
  const FLIGHT = 4.4;            // seconds from commit to landing
  const WAIT = 8;                // give up waiting for data after this long
  const REVEAL_AT = 0.8;         // fraction of the flight when the panels start to fade in
  const rEnd = homeDistance();
  const rStart = rEnd * (DESKTOP ? 7 : 4.2);

  // Remember what the controls were doing, and keep them out of the way while flying.
  const saved = { enabled: controls.enabled, autoRotate: controls.autoRotate, maxDistance: controls.maxDistance };
  controls.enabled = false;
  controls.autoRotate = false;
  controls.maxDistance = Infinity;

  // Camera pose in spherical terms (degrees, globe radii). Plain numbers, so nothing is allocated per frame.
  const sun0 = subsolar(new Date());
  const homeLon = sun0.lon + 180;              // the night side, as the core's opening view uses
  const driftLon0 = homeLon - 150;
  const cur = { lat: 8, lon: driftLon0, r: rStart };
  const from = { lat: 0, lon: 0, r: 0 };
  const to = { lat: 62, lon: homeLon, r: rEnd };
  let phase = 'drift', start = -1, commitAt = 0, revealed = false;

  const clampLat = lat => {
    const a = Math.min(62, Math.max(50, Math.abs(lat)));
    return lat < 0 ? -a : a;
  };
  const place = (lat, lon, r) => {
    const p = lat * R, l = lon * R, c = Math.cos(p);
    camera.position.set(r * c * Math.cos(l), r * Math.sin(p), -r * c * Math.sin(l));
  };
  const easeInOut = t => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  const smoother = t => t * t * t * (t * (t * 6 - 15) + 10);

  // Skip control: quiet, bottom right.
  const skip = document.createElement('button');
  skip.type = 'button';
  skip.className = 'intro-skip';
  skip.textContent = 'Skip';
  skip.setAttribute('aria-label', 'Skip the opening');
  $('slot-overlay').append(skip);

  function reveal() {
    if (revealed) return;
    revealed = true;
    body.classList.remove('intro-hold');
    body.classList.add('intro-reveal', 'intro-tagfade');
    setTimeout(() => body.classList.remove('intro-tagfade'), 1800);
    // Drop the entrance once it has played, so nothing it animated stays set on the sheet.
    setTimeout(() => body.classList.remove('intro-reveal'), 2400);
  }

  function commit(lat, lon) {
    if (phase !== 'drift') return;
    from.lat = cur.lat; from.lon = cur.lon; from.r = cur.r;
    to.lat = lat; to.r = rEnd;
    // Keep turning the way the drift was already going unless that is the long way round.
    let d = (((lon - cur.lon) % 360) + 360) % 360;
    if (d > 250) d -= 360;
    to.lon = cur.lon + d;
    phase = 'fly';
    commitAt = -1;
  }

  function finish() {
    if (phase === 'done') return;
    phase = 'done';
    place(to.lat, to.lon, to.r);
    set_flyTarget(null);
    controls.maxDistance = saved.maxDistance;
    controls.autoRotate = saved.autoRotate;
    controls.enabled = saved.enabled;
    controls.update();
    SHARED.intro.playing = false;
    reveal();
    skip.classList.add('gone');
    setTimeout(() => skip.remove(), 600);
    removeEventListener('pointerdown', onDown, true);
    removeEventListener('wheel', onSkip, true);
    removeEventListener('keydown', onSkip, true);
  }

  // Ending early lands straight on the final view. Use the selected place if there is one.
  function jumpToEnd() {
    if (phase === 'drift') {
      if (selected && haveGrid) commit(clampLat(selected.lat), selected.lon);
      else commit(62, tickSun().lon + 180);
    }
    finish();
  }
  function onSkip() { jumpToEnd(); }
  // A tap that ends the intro should not also drop a pin where it landed, but a drag should carry on
  // into turning the globe. So let the press through, and forget it if it turns out to be a click.
  let swallowUp = false;
  function onDown(e) {
    if (e.target === skip) return;           // its own click handles it
    swallowUp = e.target === canvas;
    jumpToEnd();
  }
  addEventListener('pointerdown', onDown, true);
  addEventListener('pointerup', () => {
    if (swallowUp) { swallowUp = false; set_down(null); }
  }, true);
  addEventListener('wheel', onSkip, { capture: true, passive: true });
  addEventListener('keydown', onSkip, true);
  skip.addEventListener('click', jumpToEnd);

  HOOKS.ready.push(() => {
    if (selected) commit(clampLat(selected.lat), selected.lon);
    else commit(62, tickSun().lon + 180);
  });

  // The first load finished but brought no forecast: no reason to keep waiting.
  HOOKS.data.push(() => { if (!haveGrid) commit(62, tickSun().lon + 180); });

  HOOKS.frame.push(seconds => {
    if (phase === 'done') return;
    if (start < 0) start = seconds;
    const t = seconds - start;
    set_flyTarget(null);             // nothing else steers the camera until we land

    if (phase === 'drift') {
      if (t > WAIT) { commit(62, tickSun().lon + 180); }
      else {
        // A slow sideways drift that eases in a little closer while the data loads.
        const k = 1 - Math.exp(-t / 5);
        cur.lat = 8 + 6 * k;
        cur.lon = driftLon0 + 3.2 * t;
        cur.r = rStart * (1 - 0.1 * k);
      }
    }
    if (phase === 'fly') {
      if (commitAt < 0) commitAt = seconds;
      const u = Math.min(1, (seconds - commitAt) / FLIGHT);
      // Turning leads and the approach follows, so the path bends round the globe instead of
      // heading straight in. The distance is eased in log space so it closes at an even pace.
      const a = easeInOut(Math.min(1, u / 0.9));
      const z = smoother(u);
      cur.lat = from.lat + (to.lat - from.lat) * a;
      cur.lon = from.lon + (to.lon - from.lon) * a;
      cur.r = from.r * Math.pow(to.r / from.r, z);
      if (u >= REVEAL_AT) reveal();
      if (u >= 1) { finish(); return; }
    }
    place(cur.lat, cur.lon, cur.r);
  });
}
