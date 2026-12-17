import { useEffect, useState } from 'react';
import { reducedMotion, subscribeReducedMotion } from './motion';

export const TIERS = ['full', 'lite', 'min'];

let tier = null;
let base = null;      // the machine's tier, lowered by measurement; ignores the motion setting
let measured = false; // measurement only ever lowers, and only once
const subscribers = new Set();

// The portal's "Reduce motion" setting caps the tier at lite while it is on.
function withMotionSetting(t) {
  return reducedMotion() && t === 'full' ? 'lite' : t;
}

let hardware = null;
/** The machine's tier alone, ignoring the "Reduce motion" setting. */
export function hardwareTier() {
  if (!hardware) hardware = probeHardware();
  return hardware;
}

function probeHardware() {
  if (typeof window === 'undefined') return 'full';

  const cores = navigator.hardwareConcurrency || 8;
  const mem = navigator.deviceMemory || 8;

  // Software rasterizers on GPU-less VMs usually name themselves.
  let softwareGpu = false;
  let noGpu = false;
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl') || c.getContext('experimental-webgl');
    if (!gl) {
      noGpu = true;
    } else {
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      const r = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER) || '');
      softwareGpu = /swiftshader|llvmpipe|softpipe|software|basic render|basic display|remote display|remotefx|virgl|paravirtual|hyper-v|vmware|virtualbox|citrix|parallels|qxl|vmsvga/i.test(r);
      // the browser itself says it would be rendering on the CPU
      if (!softwareGpu) {
        const c2 = document.createElement('canvas');
        const strict = c2.getContext('webgl', { failIfMajorPerformanceCaveat: true });
        if (!strict) softwareGpu = true;
        else strict.getExtension('WEBGL_lose_context')?.loseContext();
      }
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  } catch {
    noGpu = true;
  }

  const weak = cores <= 4 || mem <= 4;
  return noGpu || softwareGpu || weak ? 'lite' : 'full';
}

export function getTier() {
  if (!tier) {
    base = hardwareTier();
    tier = withMotionSetting(base);
  }
  return tier;
}

function publish(next) {
  if (next === tier) return;
  tier = next;
  subscribers.forEach((fn) => {
    try {
      fn(tier);
    } catch {
      /* a bad subscriber shouldn't take the rest down */
    }
  });
}

function setTier(next) {
  base = next;
  publish(withMotionSetting(next));
}

subscribeReducedMotion(() => {
  if (tier) publish(withMotionSetting(base));
});

export function subscribeTier(fn) {
  subscribers.add(fn);
  return () => subscribers.delete(fn);
}

/*
 * Count frames in one-second windows while something heavy is on screen.
 * The first window is thrown away — mount, fonts and the entrance animations
 * all land there and would slander a machine that's actually fine.
 */
export function measureTier(seconds = 5) {
  if (measured || typeof window === 'undefined') return () => {};
  measured = true;

  let frames = 0;
  let windowStart = performance.now();
  let windowsSeen = 0;
  let slowWindows = 0;
  let raf = requestAnimationFrame(step);

  function stop() {
    cancelAnimationFrame(raf);
  }

  function step(now) {
    frames += 1;
    const elapsed = now - windowStart;
    if (elapsed >= 1000) {
      const fps = (frames * 1000) / elapsed;
      windowsSeen += 1;
      frames = 0;
      windowStart = now;

      if (windowsSeen > 1) {
        if (fps < 24) {
          // Struggling badly — go straight to the cheapest tier.
          setTier('min');
          return stop();
        }
        if (fps < 46) slowWindows += 1;
        if (slowWindows >= 2) {
          setTier(base === 'full' ? 'lite' : 'min');
          return stop();
        }
      }

      if (windowsSeen >= seconds) return stop();
    }
    raf = requestAnimationFrame(step);
  }

  return stop;
}

/**
 * Mirror the tier onto <html data-perf="full|lite|min"> so shared CSS (the
 * sidebar, the breadcrumb) can pick cheaper ways to run the same animations.
 * Called once at startup; follows measurement and the Reduce motion setting.
 */
export function syncTierToDocument() {
  if (typeof document === 'undefined') return () => {};
  const apply = (t) => document.documentElement.setAttribute('data-perf', t);
  apply(getTier());
  return subscribeTier(apply);
}

export function usePerfTier() {
  const [current, setCurrent] = useState(getTier);
  useEffect(() => subscribeTier(setCurrent), []);
  return current;
}