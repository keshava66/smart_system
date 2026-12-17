// Durations for people to read: the unit follows the size, so a slow call
// reads "2m 05s", not "125000 ms". One place, so every page agrees.

const num = (ms) => (ms == null || ms === '' || Number.isNaN(Number(ms)) ? null : Number(ms));

// "850 ms", "1.4 s", "12 s", "3m 05s", "2h 05m", "1d 4h"
export const fmtDuration = (ms, empty = '–') => {
  const v = num(ms);
  if (v == null) return empty;
  if (v < 0) return `-${fmtDuration(-v)}`;
  if (v < 1) return v === 0 ? '0 ms' : '<1 ms';
  if (Math.round(v) < 1000) return `${Math.round(v)} ms`;
  const sec = v / 1000;
  if (sec < 59.95) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)} s`;
  const totalSec = Math.round(sec);
  const m = Math.floor(totalSec / 60);
  if (m < 60) return `${m}m ${String(totalSec % 60).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, '0')}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
};

// One number and one unit, for big figures that count up:
// { n: 1.4, unit: 's', dec: 1 }. Same thresholds as fmtDuration.
export const durationParts = (ms) => {
  const v = num(ms);
  if (v == null) return null;
  const pick = (n, unit) => {
    const dec = n < 10 && unit !== 'ms' ? 1 : 0;
    return { n: Number(n.toFixed(dec)), unit, dec };
  };
  if (Math.round(v) < 1000) return { n: Math.round(v), unit: 'ms', dec: 0 };
  if (v < 60000) return pick(v / 1000, 's');
  if (v < 3600000) return pick(v / 60000, 'min');
  if (v < 86400000) return pick(v / 3600000, 'h');
  return pick(v / 86400000, 'd');
};
