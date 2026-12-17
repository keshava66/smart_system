/*
 * Runs the gate's renderer off the page's thread. Without a GPU the browser
 * paints canvas drawing on the thread that owns the canvas; here that is this
 * worker, so the page stays free and a second core does the painting.
 */
import { createPacer } from './gateMath';
import { createRenderer } from './gateRender';

let renderer = null;
let running = false;
let raf = 0;
const pacer = createPacer();

const makeCanvas = (w = 1, h = 1) => new OffscreenCanvas(w, h);

function loop(now) {
  raf = 0;
  if (!running || !renderer || renderer.isStill()) return;
  if (pacer.tick(now)) renderer.draw(now);
  raf = requestAnimationFrame(loop);
}

function setRunning(on) {
  running = on;
  if (running && !raf && renderer && !renderer.isStill()) {
    renderer.handle({ t: 'resume' });
    pacer.reset();
    raf = requestAnimationFrame(loop);
  } else if (!running && raf) {
    cancelAnimationFrame(raf);
    raf = 0;
  }
}

// the caption is set in JohnsonText: fonts the page loaded aren't visible here, so load them again
function loadFonts(fonts) {
  if (!self.fonts || typeof FontFace === 'undefined') return;
  for (const f of fonts || []) {
    try {
      const face = new FontFace(f.family, `url(${f.url})`, { weight: f.weight, style: f.style || 'normal' });
      self.fonts.add(face);
      face.load().catch(() => { /* falls back to Arial */ });
    } catch { /* falls back to Arial */ }
  }
}

self.onmessage = ({ data: m }) => {
  if (m.t === 'init') {
    loadFonts(m.fonts);
    renderer = createRenderer({ canvas: m.canvas, makeCanvas, still: m.still, lite: m.lite, firstVisit: m.firstVisit });
    if (!renderer) self.postMessage({ t: 'failed' });
    return;
  }
  if (!renderer) return;
  if (m.t === 'run') { setRunning(m.on); return; }
  renderer.handle(m);
  // leaving still mode restarts the loop if nothing else holds it
  if (m.t === 'still') {
    if (m.on && raf) { cancelAnimationFrame(raf); raf = 0; }
    if (!m.on && running && !raf) raf = requestAnimationFrame(loop);
  }
};
