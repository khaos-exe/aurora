// Picks the quality step this device can keep up with. It is told the time between pictures and steps the
// quality down while that is slower than about 45 a second.
//
// A slow pace does not have to mean slow drawing. A browser saving battery calls only 30 times a second, and some
// viewers show only 30 pictures a second however fast the page draws. Before the first step down, the page is
// therefore asked to hold for a few frames: to put the picture it already has on the screen again, which costs
// next to nothing. If the pace stays where it was, drawing is not what sets it, and the quality is left alone.
// The pace while holding is also the best this device and browser can do, so a step that reaches it is enough.
//
// Nothing here steps back up, so a short stall (a burst of typing, another program busy for a moment) must not
// cost quality for good: the pace has to be slow over two stretches of 50 pictures in a row before anything happens.
const SLOW = 0.0225;

// levels: how many quality steps there are, 0 being the best. setLevel(n) applies one.
// tick(dt) takes the seconds since the last picture and answers true when this one is to be held.
export function createPacer(levels, setLevel) {
  const gaps = [];
  let level = 0, stage = 'watch', strikes = 0, before = 0, best = 0, kept = 0, done = false;
  const to = n => { level = n; setLevel(n); };
  const enough = pace => pace <= Math.max(SLOW, best * 1.1);
  return {
    stop() { done = true; },
    // Call when pictures stop for a reason of the page's own (covered, scrolling): what was measured is void.
    reset() { gaps.length = 0; strikes = 0; if (stage === 'hold') stage = 'watch'; },
    tick(dt) {
      if (done || dt > 0.25) return false;
      gaps.push(dt);
      if (stage === 'hold') {
        if (gaps.length < 8) return true;
        best = gaps.slice(2).sort((a, b) => a - b)[3];       // the first two still carry the last full picture
        gaps.length = 0;
        if (best > before * 0.9) { done = true; return false; }
        stage = 'try'; kept = level; to(level + 1);
        return false;
      }
      if (gaps.length < 50) return false;
      const pace = gaps.sort((a, b) => a - b)[40];           // the pace of the slowest fifth
      gaps.length = 0;
      if (stage === 'watch') {
        if (enough(pace)) { strikes = 0; return false; }
        if (++strikes < 2) return false;
        strikes = 0;
        if (level === levels - 1) { done = true; return false; }
        before = pace; stage = 'hold';
        return false;
      }
      // Trying a step. Good enough: stay here and keep watching. Otherwise go on down, remembering the last step
      // that bought anything, and come back to it from the bottom if the ones after it did not.
      if (enough(pace)) { stage = 'watch'; return false; }
      if (pace < before * 0.9) { before = pace; kept = level; }
      if (level < levels - 1) { to(level + 1); return false; }
      if (level !== kept) to(kept);
      done = true;
      return false;
    },
  };
}
